#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once: waitForEvent } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: yieldToSignals } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { EXIT_CODES, runPhaseLoop, announceResolvedModel, defaultDetectPlanningMode } = require('../orchestrator.js');
const { readDirtyPaths } = require('../resume-boundary.js');
const runtimeStateModule = require('../runtime-state.js');
const { watchQuotaStops } = require('../watchdog.js');
const { runSelfTest } = require('../selftest.js');
const { auditReason } = require('../exit-diagnostics.js');
const { readGsdState } = require('../gsd.js');
const { resumeMenu } = require('../resume-menu.js');
const { isPrototypeCheckout } = require('../review-prototype.js');

const runOptions = ['once', 'verify-only', 'detach', 'trust-project'];
const parserConfig = {
  options: {
    help: { type: 'boolean', short: 'h' },
    selftest: { type: 'boolean' },
    version: { type: 'boolean' },
    ...Object.fromEntries(runOptions.map((option) => [option, { type: 'boolean' }])),
  },
  strict: true,
  allowPositionals: true,
};

const rootHelp = `GSD Relay — Claude and Codex orchestration for GSD Core

Usage: gsd-relay <command> [options]
       gsd-relay --help | --version | --selftest

Commands:
  init       Initialise GSD project configuration
  status     Show relay ownership and the last recorded exit
  run        Run ordinary GSD orchestration
  resume     Inspect the ordinary recovery menu and continuation options
  watchdog   Report remaining work without restarting execution
  review     Operate the qualified foreground gate with a private enrollment

Options:
  -h, --help       Show this help
  --version        Show the installed package version
  --selftest       Check the local handover logic and installed runtimes.
                   Probes subscriptions and launches headless GSD help on
                   Claude and Codex, which can consume provider allowance.

Run gsd-relay <command> --help for command-specific usage.
Only use run --trust-project in a reviewed checkout. It trusts the checkout
for Codex and can enable project configuration, instructions and hooks.
`;

function reject(stderr, kind, value) {
  stderr.write(`Unsupported ${kind}: ${JSON.stringify(value)}\n`);
  return 2;
}

function requireDirectory(directory, label) {
  const status = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!status || status.isSymbolicLink() || !status.isDirectory()) {
    throw new Error(`${label} must be an existing directory`);
  }
}

function requireReadableRoadmap(roadmapPath) {
  const status = fs.lstatSync(roadmapPath, { throwIfNoEntry: false });
  if (!status || status.isSymbolicLink() || !status.isFile()) {
    throw new Error('ROADMAP.md must be an existing regular file');
  }
  fs.accessSync(roadmapPath, fs.constants.R_OK);
}

function inspectConfig(configPath) {
  const status = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (!status) return { exists: false, value: null, mode: 0o600 };
  if (status.isSymbolicLink() || !status.isFile()) {
    throw new Error('config.json must be a regular file, not a link or directory');
  }

  let value;
  try {
    value = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error('config.json must contain valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('config.json must contain a JSON object');
  }
  return { exists: true, value, mode: status.mode & 0o777 };
}

function writeConfigAtomically(planningDir, configPath, value, mode) {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const temporaryPath = path.join(
    planningDir,
    `.gsd-relay-config-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`,
  );
  let descriptor = fs.openSync(
    temporaryPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600,
  );
  try {
    fs.writeFileSync(descriptor, serialized, 'utf8');
    fs.fsyncSync(descriptor);
    fs.fchmodSync(descriptor, mode);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, configPath);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try {
      fs.unlinkSync(temporaryPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// In local-planning mode record the working tree's dirty paths as the seed baseline, so a run can
// tell the seeded clone apart from a prior crashed run's uncommitted leftovers. Committed mode needs
// no seed (the resume boundary refuses any dirty tree there). Returns { ok }: ok=false only when a
// seed was NEEDED (local mode, none recorded yet) but could not be captured, so init can exit
// non-zero rather than let a chained `run` fail closed on a missing seed.
const SEED_BASELINE_FILE = '.gsd/gsd-relay-seed-baseline.json';
function captureSeedBaseline(cwd, stdout, {
  detectPlanningMode = defaultDetectPlanningMode,
  readWorkingTreeDirtyPaths = readDirtyPaths,
  runtimeState = runtimeStateModule,
} = {}) {
  let mode;
  try {
    mode = detectPlanningMode(cwd);
  } catch {
    // The detector should fail closed to a mode rather than throw (defaultDetectPlanningMode does),
    // but an injected one may not. We cannot tell whether a seed is needed, so warn and do not fail.
    stdout.write('Warning: could not determine the planning mode, so no local-planning seed baseline was captured. If this clone gitignores .planning, re-run init.\n');
    return { ok: true };
  }
  if (!mode || mode.planningIgnored !== true) return { ok: true };

  // Never silently overwrite an existing seed. Re-running init after a crashed run is a natural
  // recovery instinct, and re-capturing from the now-dirty tree would fold the crash's leftovers into
  // the trusted seed — the exact gap the persisted seed exists to close. Keep the original; a
  // deliberate re-baseline means removing the seed file first (on a clean clone) and running init.
  // Check file PRESENCE, not readability: a corrupt seed must also block re-capture, not silently
  // re-seed from the dirty tree (the run surfaces a corrupt seed via its own fail-closed read).
  if (runtimeState.hasSeedBaseline(cwd)) {
    stdout.write(`Local-planning seed baseline already recorded; keeping it (init does not re-capture). To re-baseline a clean clone, remove ${SEED_BASELINE_FILE} and run init again.\n`);
    return { ok: true };
  }

  const paths = readWorkingTreeDirtyPaths(cwd);
  if (paths === null) {
    stdout.write('Warning: could not read the working tree to capture the local-planning seed baseline (a git error, or a staged rename/copy). Resolve it and re-run init.\n');
    return { ok: false };
  }
  try {
    runtimeState.writeSeedBaseline(cwd, { paths });
  } catch (error) {
    stdout.write(`Warning: could not record the local-planning seed baseline (${error.message}). Re-run init once resolved.\n`);
    return { ok: false };
  }
  stdout.write(`Captured local-planning seed baseline (${paths.length} dirty path(s)).\n`);
  return { ok: true };
}

function initialize(cwd, stdout, options = {}) {
  const planningDir = path.join(cwd, '.planning');
  const roadmapPath = path.join(planningDir, 'ROADMAP.md');
  const configPath = path.join(planningDir, 'config.json');
  requireDirectory(planningDir, '.planning');
  requireReadableRoadmap(roadmapPath);

  const existing = inspectConfig(configPath);
  if (existing.exists && existing.value.model_profile === 'adaptive' && existing.value.resolve_model_ids === false) {
    stdout.write(`GSD configuration already initialized at ${configPath}\n`);
  } else {
    const config = existing.exists ? { ...existing.value } : {};
    config.model_profile = 'adaptive';
    config.resolve_model_ids = false;
    writeConfigAtomically(planningDir, configPath, config, existing.mode);
    stdout.write(`Initialized GSD configuration at ${configPath}\n`);
  }
  // Config is persisted above; a needed-but-failed seed capture still fails init so `init && run`
  // does not proceed into a run that would immediately FAIL_SAFE on a missing seed.
  return captureSeedBaseline(cwd, stdout, options).ok ? 0 : 1;
}

async function main(args = process.argv.slice(2), {
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  resumeReadState = readGsdState,
  resumeChoose,
  runLoop = runPhaseLoop,
  spawnChild = spawn,
  runtimeState = runtimeStateModule,
  pid = process.pid,
  env = process.env,
  watchdogReadState,
  selfTest = runSelfTest,
  reviewTransport,
  reviewConfirm,
} = {}) {
  const config = { ...parserConfig, args, tokens: true };
  let values;
  let positionals;
  let tokens;
  try {
    ({ values, positionals, tokens } = parseArgs(config));
  } catch {
    // Recover the option spelling from tokens without using Node's error text.
    const parsed = parseArgs({ ...config, strict: false });
    const invalid = parsed.tokens.find(
      (token) => token.kind === 'option' &&
        (!Object.hasOwn(config.options, token.name) || token.value !== undefined),
    );
    return reject(stderr, 'option', invalid.rawName);
  }

  const [command, extra] = positionals;
  if (values.version && (command !== undefined || values.help || values.selftest)) {
    return reject(stderr, 'option', '--version');
  }
  if (command !== undefined && values.selftest) return reject(stderr, 'option', '--selftest');
  if (command !== 'run') {
    const runFlag = tokens.find((token) => token.kind === 'option' && runOptions.includes(token.name));
    if (runFlag) return reject(stderr, 'option', runFlag.rawName);
  }
  if (command === undefined) {
    if (values.selftest && !values.help) return selfTest({ stdout, stderr, env });
    if (values.version) stdout.write(`${require('../package.json').version}\n`);
    else if (values.help) stdout.write(rootHelp);
    else stdout.write('Usage: gsd-relay [--help | --selftest]\n');
    return 0;
  }
  if (command === 'review') {
    if (values.help) {
      stdout.write('Usage: gsd-relay review <preflight|run|resume|reconcile-completion> <private-enrollment.json>\n');
      return 0;
    }
    if (positionals.length !== 3) return reject(stderr, 'review arguments', positionals.slice(1));
    return require('../review-command.js').runReviewCommand(extra, positionals[2], {
      cwd, stdout, stderr, stdin, transport: reviewTransport, confirm: reviewConfirm,
    });
  }
  if (command !== 'init' && command !== 'run' && command !== 'watchdog' && command !== 'status' && command !== 'resume') {
    return reject(stderr, 'command', command);
  }
  if (extra !== undefined) return reject(stderr, 'command', extra);
  if (!values.help && ['init', 'run', 'resume', 'watchdog'].includes(command)) {
    try {
      if (isPrototypeCheckout(cwd)) {
        stderr.write('This checkout is enrolled in the offline review prototype. Native relay execution and continuation are disabled here.\n');
        return EXIT_CODES.NEEDS_HUMAN;
      }
    } catch {
      stderr.write('Unable to verify offline review enrollment.\n');
      return EXIT_CODES.FAIL_SAFE;
    }
  }

  async function run({ once = false, verifyOnly = false, detach = false, trustProject = false } = {}) {
    try {
      let token;
      if (env.GSD_RELAY_RUN_TOKEN) {
        const adopted = runtimeState.adoptRunOwnership(cwd, { token: env.GSD_RELAY_RUN_TOKEN, pid });
        if (!adopted.adopted) {
          stderr.write('Cannot adopt detached relay run ownership.\n');
          return EXIT_CODES.FAIL_SAFE;
        }
        token = env.GSD_RELAY_RUN_TOKEN;
      } else {
        const claimed = runtimeState.claimRunOwnership(cwd, { pid, detaching: detach });
        if (!claimed.claimed) {
          if (claimed.reason === 'unconfirmed-detach') {
            stderr.write('A detached relay launch has unconfirmed ownership.\n');
            return EXIT_CODES.NEEDS_HUMAN;
          }
          if (claimed.reason === 'unconfirmed-cleanup') {
            stderr.write('The previous runtime process tree may still be active. Check gsd-relay status and confirm cleanup before clearing the relay owner.\n');
            return EXIT_CODES.NEEDS_HUMAN;
          }
          stderr.write('Another relay phase loop already owns this repository.\n');
          return EXIT_CODES.NEEDS_HUMAN;
        }
        token = claimed.token;
      }
      if (detach) {
        const childArgs = [__filename, 'run'];
        if (once) childArgs.push('--once');
        if (verifyOnly) childArgs.push('--verify-only');
        if (trustProject) childArgs.push('--trust-project');
        let child;
        try {
          child = spawnChild(process.execPath, childArgs, {
            cwd, detached: true, stdio: 'ignore', env: { ...env, GSD_RELAY_RUN_TOKEN: token },
          });
          await waitForEvent(child, 'spawn');
        } catch (error) {
          runtimeState.releaseRunOwnership(cwd, { token });
          throw error;
        }
        child.unref();
        stdout.write(`Started detached phase loop (PID ${child.pid})\n`);
        return 0;
      }
      let exitCode = EXIT_CODES.FAIL_SAFE;
      let reason;
      let stopMetadata;
      let reportedTrust = false;
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.on('SIGINT', interrupt);
      process.on('SIGTERM', interrupt);
      try {
        exitCode = await runLoop({
          repoRoot: cwd, once, verifyOnly, trustProject, stderr, sourceEnv: env,
          onReason: (report) => { reason = report; },
          onStop: (metadata) => { stopMetadata = metadata; },
          onProgress: (progress) => {
            if (!runtimeState.updateRunProgress(cwd, { token, progress })) throw new Error('Relay ownership lost');
            if (progress.runtime === 'codex' && !reportedTrust) {
              reportedTrust = true;
              const mode = trustProject ? 'Trust requested for this run.' : 'Using saved trust. Pass --trust-project to opt in for this run.';
              stderr.write(`[relay] Codex checkout ${JSON.stringify(cwd)}. ${mode}\n`);
            }
          },
          signal: controller.signal,
          announceModel: announceResolvedModel,
          detectPlanningMode: defaultDetectPlanningMode,
          readSeedBaseline: (root) => runtimeState.readSeedBaseline(root),
          seedBaselinePresent: (root) => runtimeState.hasSeedBaseline(root),
        });
      } catch (error) {
        reason = auditReason(`Cannot run GSD phase loop: ${error.message}`);
        stderr.write(`${reason}\n`);
      } finally {
        // Keep signal handlers active until the final synchronous checks have yielded.
        await yieldToSignals();
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
      }
      if (controller.signal.aborted && stopMetadata?.cause !== 'cancelled') {
        exitCode = EXIT_CODES.NEEDS_HUMAN;
        stopMetadata = { ...stopMetadata, cause: 'cancelled' };
        const message = 'Relay interrupted by operator.';
        reason = auditReason(reason ? `${message}\n${reason}` : message);
        stderr.write(`${message}\n`);
      }
      const recorded = runtimeState.recordRunExit(cwd, { token, exitCode, ...(reason ? { reason } : {}), ...stopMetadata });
      if (!recorded.recorded) {
        stderr.write('Cannot persist relay run exit.\n');
        return EXIT_CODES.FAIL_SAFE;
      }
      return exitCode;
    } catch (error) {
      const action = detach ? 'start detached' : 'run';
      stderr.write(`Cannot ${action} GSD phase loop: ${error.message}\n`);
      return EXIT_CODES.FAIL_SAFE;
    }
  }

  if (command === 'status') {
    if (values.help) {
      stdout.write('Usage: gsd-relay status\n');
      return 0;
    }
    try {
      const ownership = runtimeState.inspectRunOwnership(cwd);
      if (ownership.owned && ownership.live) {
        const { pid: supervisorPid, progress } = ownership.owner;
        const elapsed = progress ? Math.max(0, Math.floor((Date.now() - progress.startedAt) / 1000)) : 0;
        const stage = progress ? `${progress.stage} phase ${progress.phase} (${progress.runtime}), elapsed ${elapsed}s` : 'starting';
        stdout.write(`Active relay: ${stage}, supervisor PID ${supervisorPid}\n`);
      } else if (ownership.owned) stdout.write('Relay owner recorded, but its process has exited.\n');
      else if (ownership.reason === 'unowned') stdout.write('No active relay.\n');
      else stdout.write('Relay ownership state unavailable.\n');
      const record = runtimeState.readLastExit(cwd, { strict: true });
      stdout.write(record ? `Last relay exit: ${record.outcome} (${record.exitCode})\n` : 'No relay exit recorded.\n');
      if (record?.cause) stdout.write(`Stop cause: ${record.cause}\n`);
      if (record?.reason) stdout.write(`${record.reason}\n`);
      return 0;
    } catch (error) {
      stderr.write(`Cannot read last relay exit: ${error.message}\n`);
      return EXIT_CODES.FAIL_SAFE;
    }
  }

  if (command === 'resume') {
    if (values.help) {
      stdout.write('Usage: gsd-relay resume\n');
      return 0;
    }
    try {
      return await resumeMenu({ cwd, stdin, stdout, runtimeState, readState: resumeReadState, choose: resumeChoose });
    } catch (error) {
      stderr.write(`Cannot inspect recovery: ${auditReason(error.message)}\n`);
      return EXIT_CODES.FAIL_SAFE;
    }
  }

  if (command === 'watchdog') {
    if (values.help) {
      stdout.write('Usage: gsd-relay watchdog\n');
      return 0;
    }
    return watchQuotaStops({
      repoRoot: cwd,
      readState: watchdogReadState,
      stderr,
    });
  }

  if (command === 'run') {
    const once = values.once === true;
    const verifyOnly = values['verify-only'] === true;
    if (once && verifyOnly) {
      stderr.write('--once and --verify-only cannot be combined\n');
      return 2;
    }
    if (values.help) {
      stdout.write('Usage: gsd-relay run [--once | --verify-only] [--detach] [--trust-project]\n');
      return 0;
    }
    return run({ once, verifyOnly, detach: values.detach === true, trustProject: values['trust-project'] === true });
  }

  if (values.help) {
    stdout.write('Usage: gsd-relay init\n');
    return 0;
  }

  try {
    return initialize(cwd, stdout);
  } catch (error) {
    const configPath = path.join(cwd, '.planning', 'config.json');
    stderr.write(`Cannot initialize GSD configuration at ${configPath}: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then((exitCode) => { process.exitCode = exitCode; });
}

module.exports = { main };
