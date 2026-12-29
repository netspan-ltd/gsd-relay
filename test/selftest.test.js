'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main } = require('../bin/gsd-relay.js');
const { GSD_VERSION } = require('../orchestrator-config.js');
const { runClaudeStep } = require('../adapters/claude.js');
const { exercisePhaseLoop, runSelfTest } = require('../selftest.js');

const subscription = {
  loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max',
  email: 'private@example.test',
};
const help = {
  exitCode: 0,
  signal: null,
  spawnError: null,
  limit: null,
  lifecycle: { reaped: true, error: null },
  result: {
    subtype: 'success', is_error: false,
    result: 'GSD — top commands\n/gsd-plan-phase <N>\n/gsd-execute-phase <N>',
  },
};

function fixture(t, changes = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-selftest-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = path.join(root, 'claude settings');
  const core = path.join(cfg, 'gsd-core');
  fs.mkdirSync(path.join(core, 'bin'), { recursive: true });
  if (changes.versionFile !== null) fs.writeFileSync(path.join(core, 'VERSION'), changes.versionFile ?? `${GSD_VERSION}\n`);
  if (!changes.missingTools) fs.writeFileSync(path.join(core, 'bin', 'gsd-tools.cjs'), '');
  const codexCfg = path.join(root, 'codex settings');
  fs.mkdirSync(path.join(codexCfg, 'gsd-core', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(codexCfg, 'gsd-core', 'VERSION'), changes.codexVersionFile ?? `${GSD_VERSION}\n`);
  fs.writeFileSync(path.join(codexCfg, 'gsd-core', 'bin', 'gsd-tools.cjs'), '');
  const env = {
    CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_API_KEY: 'fixture-secret', CLAUDE_CODE_SESSION_ID: 'stale',
    CODEX_HOME: codexCfg, OPENAI_API_KEY: 'fixture-secret',
  };
  const children = [];
  let claudeDispatches = 0;
  const codexCalls = [];
  const directories = new Set();
  const output = [];
  const errors = [];
  const stdout = { write: (line) => output.push(line) };
  const stderr = { write: (line) => errors.push(line) };
  function checkEnvironment(actualEnv) {
    assert.equal(actualEnv.CLAUDE_CONFIG_DIR, cfg);
    assert.equal(actualEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(actualEnv.CLAUDE_CODE_SESSION_ID, undefined);
  }
  function checkCodexEnvironment(actualEnv) {
    assert.equal(actualEnv.CODEX_HOME, codexCfg);
    assert.equal(actualEnv.OPENAI_API_KEY, undefined);
    assert.equal(actualEnv.CLAUDE_CODE_SESSION_ID, undefined);
  }
  const run = ({ stdout, stderr, env }) => runSelfTest({
    stdout, stderr, env,
    runLoop: changes.runLoop,
    spawnLocal(program, args, options) {
      if (program === 'codex') {
        checkCodexEnvironment(options.env);
        directories.add(options.cwd);
        codexCalls.push(args);
        return { status: changes.codexCliStatus ?? 0, stdout: 'codex-cli 0.177.4\n' };
      }
      assert.equal(program, 'claude');
      assert.equal(options.shell, undefined);
      assert.ok(options.timeout > 0);
      checkEnvironment(options.env);
      directories.add(options.cwd);
      children.push(args);
      if (args.length === 1) {
        fs.writeSync(options.stdio[1], '2.1.347 (Claude Code)');
        return { status: changes.cliStatus ?? 0 };
      }
      fs.writeSync(options.stdio[1], changes.authOutput ?? JSON.stringify(subscription));
      return { status: 0 };
    },
    dispatch(step, options) {
      assert.deepEqual(step, { repoRoot: [...directories][0], command: 'help', args: '--brief' });
      assert.deepEqual(fs.readdirSync(step.repoRoot), []);
      assert.ok(options.timeoutMs > 0);
      assert.equal(options.persistSession, false);
      checkEnvironment(options.sourceEnv);
      children.push(['/gsd-help']);
      const attempt = claudeDispatches++;
      return changes.evidenceByDispatch?.[attempt] ?? changes.evidence ?? help;
    },
    codexLogin(cwd, sourceEnv) {
      checkCodexEnvironment(sourceEnv);
      assert.ok(directories.has(cwd));
      codexCalls.push(['login', 'status']);
      return { authenticated: changes.codexAuth ?? true };
    },
    allowanceRead(cwd, { sourceEnv }) {
      checkCodexEnvironment(sourceEnv);
      assert.ok(directories.has(cwd));
      codexCalls.push(['account/rateLimits/read']);
      return changes.allowance ?? {
        available: true, lifecycle: { reaped: true, error: null },
        primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_800_000_000 },
      };
    },
    codexDispatch(step, options) {
      checkCodexEnvironment(options.sourceEnv);
      assert.ok(directories.has(step.repoRoot));
      assert.deepEqual(fs.readdirSync(step.repoRoot), ['.git']);
      assert.equal(step.command, 'help');
      assert.equal(step.args, '--brief');
      assert.ok(options.timeoutMs > 0);
      assert.equal(options.persistSession, false);
      codexCalls.push(['/gsd:help']);
      return changes.codexEvidence ?? {
        ...help, result: { ...help.result, result: 'GSD — top commands\n$gsd-plan-phase <N>\n$gsd-execute-phase <N>' },
      };
    },
  });

  return { root, env, stdout, stderr, output, errors, children, codexCalls, directories, run };
}

test('self-test CLI reaches both runtimes and stays outside repository ownership', async (t) => {
  const f = fixture(t);
  assert.equal(await main(['--selftest'], {
    cwd: f.root, env: f.env, stdout: f.stdout, stderr: f.stderr, selfTest: f.run,
    runtimeState: { claimRunOwnership: () => assert.fail('unexpected ownership claim') },
  }), 0);
  assert.deepEqual(f.children, [['--version'], ['auth', 'status', '--json'], ['/gsd-help']]);
  assert.deepEqual(f.codexCalls, [['--version'], ['login', 'status'], ['account/rateLimits/read'], ['/gsd:help']]);
  assert.deepEqual(f.output, [
    'PASS Offline phase loop and quota stop\n', 'PASS Claude CLI\n', 'PASS Claude subscription\n',
    'PASS Claude GSD 1.21.0\n', 'PASS Claude headless dispatch\n',
    'PASS Codex CLI\n', 'PASS Codex subscription\n', 'PASS Codex GSD 1.21.0\n',
    'PASS Codex allowance primary — 100% used, 10080 min, resets 2027-01-15T08:00:00.000Z\n',
    'PASS Codex headless dispatch\n',
  ]);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(fs.readdirSync(f.root), ['claude settings', 'codex settings']);
  assert.equal(f.directories.size, 2);
  for (const directory of f.directories) assert.equal(fs.existsSync(directory), false);
  assert.equal(f.env.ANTHROPIC_API_KEY, 'fixture-secret');
});

test('self-test help and argument validation do not start probes', async () => {
  const stdout = { write: (line) => assert.match(line, /--selftest/) };
  const stderr = { write: (line) => assert.match(line, /Unsupported option/) };
  const options = { stdout, stderr, selfTest: () => assert.fail('unexpected probe') };
  assert.equal(await main(['--selftest', '--help'], options), 0);
  for (const other of ['init', 'run', 'watchdog', '--once', '--detach', '--verify-only']) {
    assert.equal(await main(['--selftest', other], options), 2);
  }
});

test('self-test retries a transient Claude help miss and passes', async (t) => {
  const f = fixture(t, {
    evidenceByDispatch: [{ ...help, result: { ...help.result, result: 'Starting up' } }, help],
  });

  assert.equal(await f.run(f), 0);
  assert.deepEqual(f.children, [['--version'], ['auth', 'status', '--json'], ['/gsd-help'], ['/gsd-help']]);
  assert.ok(f.output.includes('PASS Claude headless dispatch\n'));
  assert.deepEqual(f.errors, []);
});

test('self-test fails closed at the responsible Claude probe', async (t) => {
  const cases = [
    ['CLI', { cliStatus: 1 }],
    ['subscription', { authOutput: 'malformed private@example.test' }],
    ['subscription', { authOutput: JSON.stringify({ ...subscription, authMethod: 'api_key' }) }],
    ['subscription', { authOutput: JSON.stringify({ ...subscription, subscriptionType: null }) }],
    ['GSD', { versionFile: null }],
    ['GSD', { versionFile: '1.25.0' }],
    ['GSD', { missingTools: true }],
    ['headless dispatch', { evidence: { ...help, spawnError: { code: 'ENOENT' }, stderr: 'fixture-secret' } }, 1],
    ['headless dispatch', { evidence: { ...help, timedOut: true, result: null } }, 2],
    ['headless dispatch', { evidence: { ...help, limit: { source: 'rate_limit_event' } } }, 1],
    ['headless dispatch', { evidence: { ...help, lifecycle: { reaped: false } } }, 1],
    ['headless dispatch', { evidence: { ...help, result: { ...help.result, result: 'private@example.test' } } }, 2],
  ];
  for (const [check, changes, dispatches = 0] of cases) {
    const f = fixture(t, changes);
    assert.equal(await f.run(f), 1);
    assert.match(f.errors.join(''), new RegExp(`^FAIL Claude ${check}:`));
    assert.ok(f.output.includes('PASS Codex headless dispatch\n'));
    assert.doesNotMatch([...f.output, ...f.errors].join(''), /fixture-secret|private@example\.test/);
    for (const directory of f.directories) assert.equal(fs.existsSync(directory), false);
    assert.equal(f.children.filter((args) => args[0] === '/gsd-help').length, dispatches, check);
  }
});

test('self-test reports Codex probe failures independently of Claude', async (t) => {
  const cases = [
    ['CLI', { codexCliStatus: 1 }],
    ['subscription', { codexAuth: false }],
    ['GSD', { codexVersionFile: '1.21.01' }],
    ['allowance', { allowance: { available: false, reason: 'private@example.test' } }],
    ['headless dispatch', { codexEvidence: { ...help, result: { ...help.result, result: 'private@example.test' } } }],
    ['headless dispatch', { codexEvidence: { ...help, timedOut: true } }],
    ['headless dispatch', { codexEvidence: { ...help, limit: { source: 'codex_turn_failed' } } }],
    ['headless dispatch', { codexEvidence: { ...help, lifecycle: { reaped: false } } }],
  ];
  for (const [check, changes] of cases) {
    const f = fixture(t, changes);
    assert.equal(await f.run(f), 1);
    assert.match(f.errors.join(''), new RegExp(`^FAIL Codex ${check}:`));
    assert.ok(f.output.includes('PASS Claude headless dispatch\n'));
    assert.doesNotMatch([...f.output, ...f.errors].join(''), /fixture-secret|private@example\.test/);
    if (check === 'allowance') assert.ok(f.output.includes('PASS Codex headless dispatch\n'));
    if (check === 'subscription') assert.equal(f.codexCalls.length, 2);
  }
});

test('Claude probe deadline reaps a hanging child', { timeout: 2500 }, async () => {
  const outcome = await runClaudeStep({ repoRoot: os.tmpdir(), command: 'help' }, {
    timeoutMs: 100,
    spawnImpl(_name, _args, options) {
      return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    },
  });
  assert.equal(outcome.timedOut, true);
  assert.deepEqual(outcome.lifecycle, { reaped: true, error: null });
});

test('offline scenario detects a loop that returns success without state-driven quota stop', async (t) => {
  await assert.rejects(exercisePhaseLoop(async () => 0), { name: 'AssertionError' });
  const f = fixture(t, { runLoop: async () => 0 });
  assert.equal(await f.run(f), 1);
  assert.match(f.errors.join(''), /^FAIL Offline phase loop and quota stop:/);
  assert.ok(f.output.includes('PASS Claude headless dispatch\n'));
});
