'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const exitCodeBeforeImport = process.exitCode;
const { main } = require('../bin/gsd-relay.js');
const { announceResolvedModel, defaultDetectPlanningMode } = require('../orchestrator.js');
const runtimeStateModule = require('../runtime-state.js');

function fixture(overrides = {}) {
  const output = [];
  const errors = [];
  const options = {
    cwd: '/offline-repository',
    stdout: { write: (message) => output.push(message) },
    stderr: { write: (message) => errors.push(message) },
    runLoop: () => assert.fail('Unexpected foreground loop'),
    spawnChild: () => assert.fail('Unexpected detached launch'),
    runtimeState: {
      claimRunOwnership: () => ({ claimed: true, token: 'a'.repeat(64) }),
      adoptRunOwnership: () => ({ adopted: true }),
      recordRunExit: () => ({ recorded: true }),
      releaseRunOwnership: () => true,
    },
    pid: 123,
    env: {},
    ...overrides,
  };
  return { output, errors, run: (...args) => main(args, options) };
}

test('importing main leaves the process exit code alone', () => {
  assert.equal(typeof main, 'function');
  assert.equal(process.exitCode, exitCodeBeforeImport);
});

test('foreground run passes the selected mode and preserves every audit exit code', async () => {
  for (const [flags, exitCode, once, verifyOnly] of [
    [[], 0, false, false],
    [[], 4, false, false],
    [['--once'], 5, true, false],
    [['--verify-only'], 3, false, true],
    [['--once', '--trust-project'], 0, true, false],
  ]) {
    const calls = [];
    const recorded = [];
    const env = { GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1', GSD_RELAY_CODEX_PERMISSION_PROFILE: 'local-test' };
    const { run, output, errors } = fixture({
      env,
      runLoop: async (options) => {
        calls.push(options);
        await new Promise((resolve) => setImmediate(resolve));
        return exitCode;
      },
      runtimeState: {
        claimRunOwnership: () => ({ claimed: true, token: 'b'.repeat(64) }),
        adoptRunOwnership: () => assert.fail('Unexpected adoption'),
        recordRunExit: (_cwd, value) => { recorded.push(value); return { recorded: true }; },
        releaseRunOwnership: () => assert.fail('Unexpected release'),
      },
    });
    assert.equal(await run('run', ...flags), exitCode);
    assert.equal(calls.length, 1);
    const { readSeedBaseline, seedBaselinePresent, onReason, onProgress, onStop, signal, stderr, ...stableOptions } = calls[0];
    assert.deepEqual(stableOptions, {
      repoRoot: '/offline-repository', once, verifyOnly, trustProject: flags.includes('--trust-project'), sourceEnv: env,
      announceModel: announceResolvedModel, detectPlanningMode: defaultDetectPlanningMode,
    });
    assert.equal(typeof readSeedBaseline, 'function', 'wires a seed-baseline reader');
    assert.equal(typeof seedBaselinePresent, 'function', 'wires a seed-presence probe');
    assert.equal(typeof onReason, 'function');
    assert.equal(typeof stderr.write, 'function');
    assert.deepEqual(recorded, [{ token: 'b'.repeat(64), exitCode }]);
    assert.deepEqual(output, []);
    assert.deepEqual(errors, []);
  }
});

test('run flags are rejected outside run, and contradictory flags are rejected before dispatch', async () => {
  for (const args of [
    ['--once'], ['--verify-only'], ['--detach'],
    ['init', '--once'], ['init', '--verify-only'], ['init', '--detach'],
    ['init', '--trust-project'], ['watchdog', '--trust-project'],
    ['watchdog', '--once'], ['watchdog', '--verify-only'], ['watchdog', '--detach'],
    ['watchdog', 'run'],
    ['run', '--once', '--verify-only'], ['run', '--detach', '--once', '--verify-only'],
    ['run', '--once=false'], ['run', '--bogus'],
  ]) {
    const { run, errors } = fixture();
    assert.equal(await run(...args), 2, args.join(' '));
    assert.equal(errors.length, 1);
  }
});

test('the first Codex dispatch reports the checkout and how trust was selected', async () => {
  for (const [flags, expected] of [[[], 'Using saved trust. Pass --trust-project'], [['--trust-project'], 'Trust requested for this run.']]) {
    const { run, errors } = fixture({
      runtimeState: {
        claimRunOwnership: () => ({ claimed: true, token: 'a'.repeat(64) }),
        updateRunProgress: () => true,
        recordRunExit: () => ({ recorded: true }),
      },
      runLoop: ({ onProgress }) => {
        onProgress({ runtime: 'claude' });
        onProgress({ runtime: 'codex' });
        onProgress({ runtime: 'codex' });
        return 0;
      },
    });
    assert.equal(await run('run', ...flags), 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('Codex checkout "/offline-repository"'));
    assert.ok(errors[0].includes(expected));
  }
});

test('empty invocation and run help exit successfully without dispatch', async () => {
  const { run, output } = fixture();
  assert.equal(await run(), 0);
  assert.equal(await run('run', '--help'), 0);
  assert.equal(await run('watchdog', '--help'), 0);
  assert.equal(await run('status', '--help'), 0);
  assert.deepEqual(output, [
    'Usage: gsd-relay [--help | --selftest]\n',
    'Usage: gsd-relay run [--once | --verify-only] [--detach] [--trust-project]\n',
    'Usage: gsd-relay watchdog\n',
    'Usage: gsd-relay status\n',
  ]);
});

test('foreground loop rejection records the fail-safe audit code', async () => {
  const recorded = [];
  const { run, errors } = fixture({
    runLoop: async () => { throw new Error('fixture failure'); },
    runtimeState: {
      claimRunOwnership: () => ({ claimed: true, token: 'c'.repeat(64) }),
      adoptRunOwnership: () => assert.fail('Unexpected adoption'),
      recordRunExit: (_cwd, value) => { recorded.push(value); return { recorded: true }; },
      releaseRunOwnership: () => true,
    },
  });
  assert.equal(await run('run'), 5);
  assert.match(errors.join(''), /fixture failure/);
  assert.deepEqual(recorded, [{
    token: 'c'.repeat(64), exitCode: 5, reason: 'Cannot run GSD phase loop: fixture failure',
  }]);
});

test('status reads the owning run explanation from disk and accepts older records', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const reason = 'execute phase 1 (codex): No committed progress.\n  GSD STATE.md: Waiting for D-08.';
  const { run, output, errors } = fixture({
    cwd: root,
    runtimeState: runtimeStateModule,
    runLoop: ({ onReason }) => { onReason(reason); return 3; },
  });
  assert.equal(await run('status'), 0);
  assert.deepEqual(output.splice(0), ['No active relay.\n', 'No relay exit recorded.\n']);
  assert.equal(fs.existsSync(path.join(root, '.gsd')), false);
  assert.equal(await run('run'), 3);
  assert.equal(runtimeStateModule.readLastExit(root).reason, reason);
  assert.equal(await run('status'), 0);
  assert.equal(output.splice(0).join(''), `No active relay.\nLast relay exit: NEEDS_HUMAN (3)\n${reason}\n`);

  const { token } = runtimeStateModule.claimRunOwnership(root);
  runtimeStateModule.recordRunExit(root, { token, exitCode: 4 });
  assert.equal(await run('status'), 0);
  assert.deepEqual(output, ['No active relay.\n', 'Last relay exit: QUOTA_EXHAUSTED (4)\n']);
  assert.deepEqual(errors, []);
});

test('a real detached child records the reason that a later status command displays', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-detached-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), '{"commit_docs":false}');
  fs.writeFileSync(path.join(root, '.planning', 'STATE.md'),
    "---\nstopped_at: Previous checkpoint\nblocked_on: 'Waiting for D-08 owner release.'\n---\n");
  execFileSync('git', ['add', '-f', '.planning/config.json'], { cwd: root, stdio: 'ignore' });

  const cli = (...args) => execFileSync(process.execPath, [require.resolve('../bin/gsd-relay.js'), ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GSD_RELAY_RUN_TOKEN: '' }, timeout: 5000,
  });
  assert.match(cli('run', '--detach'), /Started detached phase loop/);
  const deadline = Date.now() + 5000;
  while (!runtimeStateModule.readLastExit(root) && Date.now() < deadline) {
    await delay(20);
  }
  const status = cli('status');
  assert.match(status, /Last relay exit: NEEDS_HUMAN \(3\)/);
  assert.match(status, /mode=blocked/);
  assert.match(status, /GSD STATE\.md: Waiting for D-08 owner release\./);
  assert.doesNotMatch(status, /Previous checkpoint/);
});

test('detach launches one foreground child, forwards the mode, and unrefs once', async () => {
  for (const flags of [[], ['--once'], ['--verify-only'], ['--once', '--trust-project']]) {
    const calls = [];
    let unrefs = 0;
    const child = new EventEmitter();
    child.pid = 12345;
    child.unref = () => { unrefs += 1; };
    const { run, output, errors } = fixture({
      env: { GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1', GSD_RELAY_CODEX_PERMISSION_PROFILE: 'local-test' },
      spawnChild: (...args) => {
        calls.push(args);
        return child;
      },
    });

    const pending = run('run', '--detach', ...flags);
    assert.equal(unrefs, 0);
    assert.deepEqual(output, []);
    child.emit('spawn');
    assert.equal(await pending, 0);
    assert.equal(calls.length, 1);
    const [executable, argv, options] = calls[0];
    assert.equal(executable, process.execPath);
    assert.deepEqual(argv, [require.resolve('../bin/gsd-relay.js'), 'run', ...flags]);
    assert.equal(options.cwd, '/offline-repository');
    assert.equal(options.detached, true);
    assert.equal(options.stdio, 'ignore');
    assert.equal(options.env.GSD_RELAY_RUN_TOKEN, 'a'.repeat(64));
    assert.equal(options.env.GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT, '1');
    assert.equal(options.env.GSD_RELAY_CODEX_PERMISSION_PROFILE, 'local-test');
    assert.equal(unrefs, 1);
    assert.deepEqual(output, ['Started detached phase loop (PID 12345)\n']);
    assert.deepEqual(errors, []);
  }
});

test('detach reports a failed spawn without announcing a PID', async () => {
  const child = new EventEmitter();
  child.unref = () => assert.fail('Unexpected unref');
  const released = [];
  const { run, output, errors } = fixture({
    spawnChild: () => child,
    runtimeState: {
      claimRunOwnership: () => ({ claimed: true, token: 'd'.repeat(64) }),
      adoptRunOwnership: () => assert.fail('Unexpected adoption'),
      recordRunExit: () => assert.fail('Detached parent must not record an exit'),
      releaseRunOwnership: (_cwd, value) => { released.push(value); return true; },
    },
  });
  const pending = run('run', '--detach');
  child.emit('error', new Error('fixture spawn failure'));
  assert.equal(await pending, 5);
  assert.deepEqual(output, []);
  assert.match(errors.join(''), /fixture spawn failure/);
  assert.deepEqual(released, [{ token: 'd'.repeat(64) }]);
});

test('adopts detached ownership before the foreground loop and blocks competing detach claims', async () => {
  const calls = [];
  const adopted = [];
  const { run } = fixture({
    env: { GSD_RELAY_RUN_TOKEN: 'e'.repeat(64) },
    runtimeState: {
      claimRunOwnership: () => ({ claimed: false, reason: 'already-running' }),
      adoptRunOwnership: (_cwd, value) => { adopted.push(value); return { adopted: true }; },
      recordRunExit: () => ({ recorded: true }),
      releaseRunOwnership: () => true,
    },
    runLoop: async () => { calls.push('loop'); return 0; },
  });
  assert.equal(await run('run'), 0);
  assert.deepEqual(adopted, [{ token: 'e'.repeat(64), pid: 123 }]);
  assert.deepEqual(calls, ['loop']);

  const blocked = fixture({ runtimeState: {
    claimRunOwnership: () => ({ claimed: false, reason: 'already-running' }),
    adoptRunOwnership: () => assert.fail('Unexpected adoption'),
    recordRunExit: () => assert.fail('Unexpected exit record'),
    releaseRunOwnership: () => true,
  } });
  assert.equal(await blocked.run('run', '--detach'), 3);
});

test('two detached launch attempts reserve exactly one child and invalid adoption fails safe', async () => {
  let claimed = false;
  let spawns = 0;
  const child = new EventEmitter();
  child.pid = 777;
  child.unref = () => {};
  const runtimeState = {
    claimRunOwnership: () => {
      if (claimed) return { claimed: false, reason: 'already-running' };
      claimed = true;
      return { claimed: true, token: 'f'.repeat(64) };
    },
    adoptRunOwnership: () => ({ adopted: false, reason: 'invalid-token' }),
    recordRunExit: () => ({ recorded: true }),
    releaseRunOwnership: () => true,
  };
  const first = fixture({ runtimeState, spawnChild: () => { spawns += 1; return child; } });
  const second = fixture({ runtimeState, spawnChild: () => { spawns += 1; return child; } });
  const pending = first.run('run', '--detach');
  child.emit('spawn');
  assert.equal(await pending, 0);
  assert.equal(await second.run('run', '--detach'), 3);
  assert.equal(spawns, 1);

  const adopted = fixture({ env: { GSD_RELAY_RUN_TOKEN: 'f'.repeat(64) }, runtimeState });
  assert.equal(await adopted.run('run'), 5);
});


test('status separates live owner progress from a previous exit', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-live-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prior = runtimeStateModule.claimRunOwnership(root);
  runtimeStateModule.recordRunExit(root, { token: prior.token, exitCode: 3, cause: 'cancelled' });
  const active = runtimeStateModule.claimRunOwnership(root);
  runtimeStateModule.updateRunProgress(root, { token: active.token, progress: { phase: '6', stage: 'verify', runtime: 'claude', startedAt: Date.now() } });
  const { run, output } = fixture({ cwd: root, runtimeState: runtimeStateModule });
  assert.equal(await run('status'), 0);
  assert.match(output.join(''), /Active relay: verify phase 6 \(claude\)/);
  assert.match(output.join(''), /Last relay exit: NEEDS_HUMAN/);
  runtimeStateModule.releaseRunOwnership(root, { token: active.token });
});

test('resume blocks an active owner without launching a runtime', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = runtimeStateModule.claimRunOwnership(root);
  const { run, output } = fixture({ cwd: root, runtimeState: runtimeStateModule });
  assert.equal(await run('resume'), 3);
  assert.match(output.join(''), /ownership is active or unsafe/);
  runtimeStateModule.releaseRunOwnership(root, { token: owner.token });
});

test('resume offers a current verification gap and ignores an earlier quota restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-resume-gap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const phase = path.join(root, '.planning', 'phases', '01.02-immo-filter');
  fs.mkdirSync(phase, { recursive: true });
  const canonical = path.join(phase, '01.02-VERIFICATION.md');
  const correction = path.join(phase, '01.02-CORRECTION-VERIFICATION.md');
  fs.writeFileSync(canonical, 'Required drawer label is missing.');
  fs.writeFileSync(correction, 'A secondary worksheet.');
  const owner = runtimeStateModule.claimRunOwnership(root);
  runtimeStateModule.recordRunExit(root, { token: owner.token, exitCode: 4, cause: 'quota' });
  let out = '';
  let choice = '3';
  const { run } = fixture({
    cwd: root, runtimeState: runtimeStateModule,
    stdin: { isTTY: true }, stdout: { isTTY: true, write: (line) => { out += line; } },
    resumeReadState: () => ({ workRemaining: true, nextPhase: '1.2', phases: [
      { id: '1.2', hasContext: true, plans: [], roadmapComplete: false, verificationStatus: 'gaps_found' },
    ] }),
    resumeChoose: async () => choice,
  });
  assert.equal(await run('resume'), 0);
  assert.match(out, /1\. Show verification report excerpt/);
  assert.match(out, /2\. Show working-tree status/);
  assert.match(out, /3\. Show interactive claude handoff/);
  assert.match(out, /\/gsd-plan-phase 1\.2 --gaps\n/);
  assert.doesNotMatch(out, /watchdog/);
  choice = '1';
  out = '';
  assert.equal(await run('resume'), 0);
  assert.match(out, /Required drawer label is missing/);
  assert.doesNotMatch(out, /secondary worksheet/);
  fs.renameSync(canonical, path.join(phase, 'VERIFICATION.md'));
  fs.renameSync(correction, path.join(phase, '99-VERIFICATION.md'));
  out = '';
  assert.equal(await run('resume'), 0);
  assert.match(out, /Required drawer label is missing/);
});

test('resume reads legacy degraded quota stops without proposing watchdog restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-resume-fallback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  for (const [stage, exitCode, cause, expected] of [
    ['autonomous', 4, 'quota', /Show interactive claude handoff/],
    ['execute', 3, 'cancelled', /\/gsd-execute-phase 1 --wave 1 --no-transition\n/],
  ]) {
    const owner = runtimeStateModule.claimRunOwnership(root);
    runtimeStateModule.updateRunProgress(root, { token: owner.token, progress: { phase: '1', stage, runtime: 'claude', startedAt: Date.now() } });
    runtimeStateModule.recordRunExit(root, { token: owner.token, exitCode, cause });
    let out = '';
    const { run } = fixture({
      cwd: root, runtimeState: runtimeStateModule,
      stdin: { isTTY: true }, stdout: { isTTY: true, write: (line) => { out += line; } },
      resumeReadState: () => ({ workRemaining: true, nextPhase: '1', phases: [
        { id: '1', hasContext: true, plans: [{ id: '01-01', wave: 1, halted: false, hasSummary: false }], roadmapComplete: false, verificationStatus: 'missing' },
      ] }),
      resumeChoose: async () => '2',
    });
    assert.equal(await run('resume'), 0);
    assert.match(out, expected);
  }
});

test('resume refuses a handoff when another run completes while the menu is open', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-resume-changed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  const owner = runtimeStateModule.claimRunOwnership(root);
  runtimeStateModule.recordRunExit(root, { token: owner.token, exitCode: 3, cause: 'cancelled' });
  let state = { workRemaining: true, nextPhase: '1', phases: [
    { id: '1', hasContext: true, plans: [{ id: '01-01', wave: 1, halted: false, hasSummary: false }], roadmapComplete: false, verificationStatus: 'missing' },
  ] };
  let out = '';
  const { run } = fixture({
    cwd: root, runtimeState: runtimeStateModule,
    stdin: { isTTY: true }, stdout: { isTTY: true, write: (line) => { out += line; } },
    resumeReadState: () => state,
    resumeChoose: async () => {
      const next = runtimeStateModule.claimRunOwnership(root);
      runtimeStateModule.recordRunExit(root, { token: next.token, exitCode: 0 });
      state = { workRemaining: false, phases: [] };
      return '2';
    },
  });
  assert.equal(await run('resume'), 3);
  assert.match(out, /GSD state or relay ownership changed/);
  assert.doesNotMatch(out, /\$gsd-execute-phase/);
});

test('the owning CLI cancels before dispatch or after reaping its runtime', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-signals-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'supervisor.js');
  fs.writeFileSync(script, `
    const { spawn, spawnSync } = require('node:child_process');
    const fs = require('node:fs');
    const { main } = require(${JSON.stringify(require.resolve('../bin/gsd-relay.js'))});
    const { runPhaseLoop } = require(${JSON.stringify(require.resolve('../orchestrator.js'))});
    const { runClaudeStep } = require(${JSON.stringify(require.resolve('../adapters/claude.js'))});
    let reads = 0, dirtyReads = 0;
    const scenario = process.argv[2];
    const localBoundary = scenario === 'local-boundary';
    const interrupt = () => {
      process.kill(process.pid, 'SIGTERM');
      spawnSync(process.execPath, ['-e', '']);
    };
    const limited = () => ({ limit: { source: 'fixture' }, lifecycle: { reaped: true, error: null } });
    const success = () => ({ exitCode: 0, lifecycle: { reaped: true, error: null } });
    main(localBoundary ? ['run', '--once'] : ['run'], { runLoop: (options) => runPhaseLoop({
      ...options,
      detectPlanningMode: localBoundary ? () => ({ ok: true, planningIgnored: true }) : undefined,
      readSeedBaseline: () => [],
      readWorkingTreeDirtyPaths() {
        if (++dirtyReads === 2 && localBoundary) interrupt();
        return [];
      },
      announceModel() {
        if (scenario === 'pre-dispatch') {
          fs.writeFileSync('model-started', '');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
        }
      },
      readHead: () => 'fixture',
      readState() {
        if (++reads === 2 && scenario === 'quota-snapshot') interrupt();
        return { workRemaining: true, nextPhase: '1', phases: [
          { id: '1', hasContext: !localBoundary || reads > 1, plans: [], roadmapComplete: false, verificationStatus: null },
        ] };
      },
      prepareReissue: () => ({ allowed: true }),
      adapters: localBoundary ? { claude: success } : scenario === 'quota-snapshot' ? { claude: limited, codex: limited } : { claude: (step, adapterOptions) => runClaudeStep(step, {
        ...adapterOptions, sourceEnv: {}, spawnImpl: (_command, _args, opts) => {
          fs.writeFileSync('dispatched', '');
          return spawn(process.execPath, ['-e',
            "const fs = require('node:fs'); fs.writeFileSync('runtime.pid.tmp', String(process.pid)); fs.renameSync('runtime.pid.tmp', 'runtime.pid'); setInterval(() => {}, 1000)"], opts);
        },
      }) },
    }) }).then((code) => { process.exitCode = code; });
  `);
  for (const [signal, preDispatch] of [['SIGINT', false], ['SIGTERM', false], ['SIGTERM', true]]) {
    const cwd = fs.mkdtempSync(path.join(root, 'checkout-'));
    const marker = path.join(cwd, preDispatch ? 'model-started' : 'runtime.pid');
    const supervisor = spawn(process.execPath, [script, ...(preDispatch ? ['pre-dispatch'] : [])], { cwd, stdio: 'ignore' });
    const closed = once(supervisor, 'close');
    try {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(marker) && supervisor.exitCode === null && Date.now() < deadline) await delay(20);
      assert.equal(fs.existsSync(marker), true);
      const runtimePid = preDispatch ? null : Number(fs.readFileSync(marker, 'utf8'));
      assert.equal(runtimeStateModule.inspectRunOwnership(cwd).owner.progress.stage, 'plan');
      assert.equal(supervisor.kill(signal), true);
      assert.deepEqual(await closed, [3, null]);
      const audit = runtimeStateModule.readLastExit(cwd);
      assert.equal(audit.cause, 'cancelled');
      assert.equal(audit.cleanupFailed, false);
      assert.equal(audit.restartEligible, false);
      assert.equal(runtimeStateModule.inspectRunOwnership(cwd).owned, false);
      if (preDispatch) assert.equal(fs.existsSync(path.join(cwd, 'dispatched')), false);
      else assert.throws(() => process.kill(runtimePid, 0), { code: 'ESRCH' });
    } finally {
      if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGTERM');
    }
  }
  for (const [scenario, runtime, stage] of [['quota-snapshot', 'claude', 'plan'], ['local-boundary', 'claude', 'discuss']]) {
    const cwd = fs.mkdtempSync(path.join(root, 'checkout-'));
    const supervisor = spawn(process.execPath, [script, scenario], { cwd, stdio: 'ignore' });
    assert.deepEqual(await once(supervisor, 'close'), [3, null]);
    const audit = runtimeStateModule.readLastExit(cwd);
    assert.equal(audit.cause, 'cancelled');
    assert.equal(audit.progress.runtime, runtime);
    assert.equal(audit.progress.stage, stage);
    assert.equal(audit.restartEligible, false);
  }
});
