'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeSubscriptionEnvironment, runClaudeStep } = require('./adapters/claude.js');
const { checkCodexLogin, codexSubscriptionEnvironment, readCodexAllowance, runCodexStep } = require('./adapters/codex.js');
const { EXIT_CODES, runPhaseLoop } = require('./orchestrator.js');
const { GSD_VERSION } = require('./orchestrator-config.js');

const localProbeTimeoutMs = 10_000;
const helpTimeoutMs = 60_000;

function isSubscription(output) {
  let status;
  try {
    status = JSON.parse(output);
  } catch {
    return false;
  }
  return status?.loggedIn === true && status.authMethod === 'claude.ai' &&
    status.apiProvider === 'firstParty' && typeof status.subscriptionType === 'string' &&
    !/^(?:none|unknown|free)?$/i.test(status.subscriptionType.trim());
}

function hasMatchingGsd(directory) {
  try {
    return fs.readFileSync(path.join(directory, 'VERSION'), 'utf8').trim() === GSD_VERSION &&
      fs.statSync(path.join(directory, 'bin', 'gsd-tools.cjs')).isFile();
  } catch {
    return false;
  }
}

function helpFailure(evidence) {
  if (evidence?.lifecycle?.reaped !== true || evidence.lifecycle.error) {
    return 'Claude process-tree cleanup could not be confirmed';
  }
  if (evidence.timedOut) return 'Claude help command timed out';
  if (evidence.limit) return 'Claude subscription quota blocked the help command';

  const result = evidence.result;
  if (evidence.exitCode !== 0 || evidence.signal || evidence.spawnError ||
      result?.subtype !== 'success' || result.is_error !== false ||
      typeof result.result !== 'string' || !/GSD\s*[—–-]\s*top commands/i.test(result.result) ||
      !result.result.includes('/gsd-plan-phase') || !result.result.includes('/gsd-execute-phase')) {
    return 'Claude did not return the installed GSD help reference';
  }
  return null;
}

async function exercisePhaseLoop(runLoop = runPhaseLoop) {
  function state({ hasContext = true, plans = [], complete = false } = {}) {
    return {
      nextPhase: complete ? null : '1',
      workRemaining: !complete,
      phases: [{
        id: '1', hasContext, plans, complete, roadmapComplete: complete,
        verificationStatus: complete ? 'passed' : 'missing',
      }],
    };
  }

  const plan = { id: '01-01', wave: 1, halted: false, hasSummary: false };
  const summarizedPlans = [{ ...plan, hasSummary: true }];
  const executed = state({ plans: summarizedPlans });
  const snapshots = [
    [state({ hasContext: false }), 'before'],
    [state(), 'context'],
    [state({ plans: [plan] }), 'plan'],
    [executed, 'summary'],
    [executed, 'summary'],
  ];
  const expected = [
    ['claude', 'discuss', null, 'discuss-phase', '1 --auto'],
    ['claude', 'plan', null, 'plan-phase', '1 --auto --skip-research'],
    ['codex', 'execute', 1, 'execute-phase', '1 --auto --wave 1 --no-transition'],
    ['claude', 'verify', null, 'execute-phase', '1 --auto --no-transition'],
  ];
  const repoRoot = 'self-test-fixture';
  const lifecycle = { reaped: true, error: null };
  let stateReads = 0;
  let headReads = 0;
  let attempts = 0;
  let boundaryChecks = 0;

  const adapter = (runtime) => async (step) => {
    assert.equal(stateReads, attempts + 1);
    assert.equal(headReads, attempts + 1);
    assert.equal(step.repoRoot, repoRoot);
    assert.equal(step.phase, '1');
    assert.ok(Object.isFrozen(step));
    assert.deepEqual([runtime, step.stage, step.wave, step.command, step.args], expected[attempts++]);
    if (attempts === 4) {
      return { exitCode: 0, lifecycle, limit: { source: 'rate_limit_event' } };
    }
    return { exitCode: 0, lifecycle, limit: null };
  };

  const exitCode = await runLoop({
    repoRoot,
    readState(root) {
      assert.equal(root, repoRoot);
      assert.equal(stateReads, attempts);
      return snapshots[stateReads++][0];
    },
    readHead(root) {
      assert.equal(root, repoRoot);
      assert.equal(headReads, attempts);
      return snapshots[headReads++][1];
    },
    adapters: { claude: adapter('claude'), codex: adapter('codex') },
    prepareReissue(root) {
      assert.equal(root, repoRoot);
      assert.equal(attempts, 4);
      assert.equal(stateReads, 5);
      assert.equal(headReads, 5);
      assert.equal(++boundaryChecks, 1);
      return { allowed: true };
    },
    stderr: { write: (text) => assert.match(text, /Automatic handover is disabled/) },
  });

  assert.equal(exitCode, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(attempts, expected.length);
  assert.equal(boundaryChecks, 1);
  assert.equal(stateReads, snapshots.length);
  assert.equal(headReads, snapshots.length);
}

async function checkClaude({ stdout, fail, env, spawnLocal, dispatch }) {
  const sourceEnv = claudeSubscriptionEnvironment(env);
  const claudeHome = path.resolve(sourceEnv.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  if (sourceEnv.CLAUDE_CONFIG_DIR) sourceEnv.CLAUDE_CONFIG_DIR = claudeHome;
  let scratch;
  try {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-selftest-'));
  } catch {
    return fail('Claude preflight', 'could not create a temporary directory');
  }

  const probe = (args) => {
    // The Claude CLI can drop buffered output when launched with a synchronous pipe.
    const outputFile = path.join(scratch, 'probe-output');
    let fd;
    try {
      fd = fs.openSync(outputFile, 'w+', 0o600);
      const result = spawnLocal('claude', args, {
        cwd: scratch,
        env: sourceEnv,
        stdio: ['ignore', fd, 'ignore'],
        timeout: localProbeTimeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
      });
      if (result.status !== 0 || result.error || fs.fstatSync(fd).size > 65_536) return '';
      return fs.readFileSync(outputFile, 'utf8').trim();
    } catch {
      return '';
    } finally {
      if (fd !== undefined) {
        fs.closeSync(fd);
        fs.rmSync(outputFile, { force: true });
      }
    }
  };
  try {
    const version = probe(['--version']);
    if (!/^\d+\.\d+\.\d+\b.*\bClaude Code\b/.test(version)) {
      return fail('Claude CLI', 'could not confirm a Claude Code installation');
    }
    stdout.write('PASS Claude CLI\n');

    const auth = probe(['auth', 'status', '--json']);
    if (!isSubscription(auth)) {
      return fail('Claude subscription', 'could not confirm first-party Claude subscription login');
    }
    stdout.write('PASS Claude subscription\n');

    if (!hasMatchingGsd(path.join(claudeHome, 'gsd-core'))) {
      return fail('Claude GSD', `expected GSD Core ${GSD_VERSION} in the Claude installation`);
    }
    stdout.write(`PASS Claude GSD ${GSD_VERSION}\n`);

    const dispatchHelp = () => dispatch({ repoRoot: scratch, command: 'help', args: '--brief' }, {
      sourceEnv, timeoutMs: helpTimeoutMs, persistSession: false,
    });
    let failure;
    try {
      const evidence = await dispatchHelp();
      failure = helpFailure(evidence);
      if (failure && evidence?.lifecycle?.reaped === true && !evidence.lifecycle.error &&
          !evidence.limit && !evidence.spawnError) {
        failure = helpFailure(await dispatchHelp());
      }
    } catch {
      return fail('Claude headless dispatch', 'could not run the GSD help command');
    }
    if (failure) return fail('Claude headless dispatch', failure);
    stdout.write('PASS Claude headless dispatch\n');
    return 0;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function checkCodex({ stdout, fail, env, spawnLocal, codexLogin, codexDispatch, allowanceRead }) {
  const sourceEnv = codexSubscriptionEnvironment(env);
  const codexHome = sourceEnv.CODEX_HOME || path.join(os.homedir(), '.codex');
  let scratch;
  try {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-codex-selftest-')));
  } catch {
    return fail('Codex preflight', 'could not create a temporary directory');
  }
  const options = {
    cwd: scratch, env: sourceEnv, encoding: 'utf8', timeout: localProbeTimeoutMs,
    killSignal: 'SIGKILL', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  };
  try {
    const version = spawnLocal('codex', ['--version'], options);
    if (version.status !== 0 || version.error || !/^codex-cli \d+\.\d+\.\d+\b/.test(version.stdout ?? '')) {
      return fail('Codex CLI', 'could not confirm a Codex CLI installation');
    }
    stdout.write('PASS Codex CLI\n');

    const login = await codexLogin(scratch, sourceEnv);
    if (!login.authenticated) return fail('Codex subscription', 'could not confirm ChatGPT login');
    stdout.write('PASS Codex subscription\n');

    const matchingGsd = hasMatchingGsd(path.join(codexHome, 'gsd-core'));
    let exit = matchingGsd ? 0 : fail('Codex GSD', `expected GSD Core ${GSD_VERSION} in the Codex installation`);
    if (matchingGsd) stdout.write(`PASS Codex GSD ${GSD_VERSION}\n`);

    const allowance = await allowanceRead(scratch, { sourceEnv });
    if (!allowance?.available || allowance.lifecycle?.reaped !== true || allowance.lifecycle.error) {
      const reasons = new Map([
        ['cleanup', 'process-tree cleanup could not be confirmed'],
        ['timeout', 'account allowance request timed out'],
        ['chatgpt-login', 'could not confirm ChatGPT login'],
      ]);
      exit = fail('Codex allowance', reasons.get(allowance?.reason) ?? 'first-party account allowance unavailable');
      if (allowance?.lifecycle?.reaped === false || allowance?.lifecycle?.error) return exit;
    } else {
      for (const [name, window] of [['primary', allowance.primary], ['secondary', allowance.secondary]]) {
        if (!window) continue;
        const duration = window.windowDurationMins === null ? 'duration unavailable' : `${window.windowDurationMins} min`;
        const reset = window.resetsAt === null ? 'reset unavailable' : `resets ${new Date(window.resetsAt * 1000).toISOString()}`;
        stdout.write(`PASS Codex allowance ${name} — ${window.usedPercent}% used, ${duration}, ${reset}\n`);
      }
    }
    if (!matchingGsd) return exit;

    const git = spawnSync('git', ['init', '-q'], options);
    if (git.status !== 0 || git.error) return fail('Codex headless dispatch', 'could not initialize the disposable Git repository');
    const attempt = await codexDispatch({ repoRoot: scratch, command: 'help', args: '--brief' }, {
      sourceEnv, timeoutMs: helpTimeoutMs, persistSession: false,
    });
    if (attempt?.lifecycle?.reaped !== true || attempt.lifecycle.error) {
      return fail('Codex headless dispatch', 'process-tree cleanup could not be confirmed');
    }
    if (attempt.timedOut) return fail('Codex headless dispatch', 'help command timed out');
    if (attempt.limit) return fail('Codex headless dispatch', 'subscription quota blocked the help command');
    const result = attempt.result;
    if (attempt.exitCode !== 0 || attempt.signal || attempt.spawnError || result?.subtype !== 'success' ||
        result.is_error !== false || typeof result.result !== 'string' ||
        !/GSD\s*[—–-]\s*top commands/i.test(result.result) ||
        !/(?:\/gsd[:-]|\$gsd-)plan-phase\s+<N>/.test(result.result) ||
        !/(?:\/gsd[:-]|\$gsd-)execute-phase\s+<N>/.test(result.result)) {
      return fail('Codex headless dispatch', 'did not return the installed GSD help reference');
    }
    stdout.write('PASS Codex headless dispatch\n');
    return exit;
  } catch {
    return fail('Codex preflight', 'could not complete the runtime probes');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function runSelfTest({
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  spawnLocal = spawnSync,
  dispatch = runClaudeStep,
  codexLogin = checkCodexLogin,
  codexDispatch = runCodexStep,
  allowanceRead = readCodexAllowance,
  runLoop = runPhaseLoop,
} = {}) {
  function fail(check, reason) {
    stderr.write(`FAIL ${check}: ${reason}\n`);
    return 1;
  }

  let offlineExit = 0;
  try {
    await exercisePhaseLoop(runLoop);
    stdout.write('PASS Offline phase loop and quota stop\n');
  } catch {
    offlineExit = fail('Offline phase loop and quota stop', 'stubbed relay did not complete the expected transitions');
  }

  let claudeExit;
  try {
    claudeExit = await checkClaude({ stdout, fail, env, spawnLocal, dispatch });
  } catch {
    claudeExit = fail('Claude preflight', 'could not complete the runtime probes');
  }
  const codexExit = await checkCodex({ stdout, fail, env, spawnLocal, codexLogin, codexDispatch, allowanceRead });
  return offlineExit || claudeExit || codexExit;
}

module.exports = { exercisePhaseLoop, runSelfTest };
