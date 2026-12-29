'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { runClaudeStep } = require('../adapters/claude');

const successfulResult = { type: 'result', subtype: 'success', is_error: false, result: 'planned' };
const weeklyResetAt = 1_798_000_000;
const warning = {
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'allowed_warning', rateLimitType: 'seven_day', resetsAt: weeklyResetAt - 1,
    overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled',
    unifiedWindows: { seven_day: { status: 'allowed_warning', resetsAt: weeklyResetAt } },
  },
};
const allowed = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } };
const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } };
const assistantRateLimit = { type: 'assistant', error: 'rate_limit' };
const fixture = `
  const { writeSync } = require('node:fs');
  const { setTimeout } = require('node:timers/promises');
  const { stdout, stderr, exitCode, signal } = JSON.parse(process.argv[1]);

  (async () => {
    for (const chunk of stdout) {
      writeSync(1, Buffer.from(chunk, 'base64'));
      if (stdout.length > 1) await setTimeout(15);
    }
    writeSync(2, stderr);
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = exitCode;
  })();
`;

function runFixture(repoRoot, {
  stdout = [], stderr = '', exitCode = 0, signal = null, invocation = {}, inspectLaunch = () => {},
} = {}) {
  return runClaudeStep({ repoRoot, command: 'plan-phase', ...invocation }, {
    spawnImpl(executable, argv, options) {
      inspectLaunch(executable, argv, options);
      const config = { stdout: stdout.map((chunk) => Buffer.from(chunk).toString('base64')), stderr, exitCode, signal };
      return spawn(process.execPath, ['-e', fixture, JSON.stringify(config)], options);
    },
  });
}

function jsonLines(...records) {
  return records.map((record) => JSON.stringify(record)).join('\n');
}

test('launches a fresh unattended Claude child with scoped settings and its repository cwd', async (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd relay repo '));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const strippedOverrides = [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_PROFILE',
    'ANTHROPIC_FEDERATION_RULE_ID', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  ];
  const previous = new Map();
  for (const [key, dummyValue] of [
    ...strippedOverrides.map((key) => [key, 'dummy-value']),
    ['CLAUDE_CODE_OAUTH_TOKEN', 'dummy-subscription-token'],
    ['CLAUDE_CONFIG_DIR', path.join(repoRoot, 'claude config')],
  ]) {
    previous.set(key, process.env[key]);
    process.env[key] = dummyValue;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const evidence = await runFixture(repoRoot, {
    invocation: {
      command: 'discuss-phase',
      args: '6 --auto',
      instructions: 'Finish and commit CONTEXT.md, then stop before the native auto_advance step. Never invoke plan-phase.',
    },
    stdout: [`{"type":"system","subtype":"init"}\n${JSON.stringify(successfulResult)}\n`],
    stderr: 'local fixture diagnostic\n',
    inspectLaunch(executable, argv, options) {
      assert.equal(executable, 'claude');
      assert.deepEqual(argv.slice(0, 9), [
        '-p', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
        '--output-format', 'stream-json', '--verbose', '--strict-mcp-config',
      ]);
      assert.equal(argv[9], '--settings');
      const { allow } = JSON.parse(argv[10]).permissions;
      assert.ok(allow.includes('Bash(gsd_run *)'));
      assert.ok(allow.includes(`Bash(node "${path.join(process.env.CLAUDE_CONFIG_DIR, 'gsd-core/bin/gsd-tools.cjs')}" *)`));
      assert.ok(allow.includes('Bash(git status *)'));
      assert.ok(allow.includes('Bash(git commit *)'));
      for (const broadRule of ['Bash', 'Bash(*)', 'Bash(node *)', 'Bash(git *)', 'mcp__*']) {
        assert.ok(!allow.includes(broadRule));
      }
      assert.equal(argv[11], '--append-system-prompt');
      assert.match(argv[12], /unattended.*routine decisions.*safety gates/);
      assert.match(argv[12], /Stage boundary: Finish and commit CONTEXT\.md, then stop before the native auto_advance step\. Never invoke plan-phase\./);
      assert.deepEqual(argv.slice(13), ['--', '/gsd-discuss-phase 6 --auto']);
      assert.equal(options.cwd, repoRoot);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(options.detached, true);
      assert.ok(!options.shell);
      for (const key of strippedOverrides) assert.equal(options.env[key], undefined, key);
      assert.equal(options.env.PATH, process.env.PATH);
      assert.equal(options.env.HOME, process.env.HOME);
      assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, 'dummy-subscription-token');
      assert.equal(options.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
    },
  });

  assert.deepEqual(evidence, {
    exitCode: 0, signal: null, spawnError: null, result: successfulResult,
    stderr: 'local fixture diagnostic\n', limit: null, weeklyResetAt: null,
    lifecycle: { reaped: true, error: null },
  });
  assert.deepEqual(fs.readdirSync(repoRoot), []);
  for (const key of strippedOverrides) assert.equal(process.env[key], 'dummy-value');
});

test('settles only after lifecycle cleanup and excludes stale session identity', async (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd relay repo '));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const before = { session: process.env.CLAUDE_CODE_SESSION_ID, token: process.env.GSD_RELAY_RUN_TOKEN };
  process.env.CLAUDE_CODE_SESSION_ID = 'stale-session';
  process.env.GSD_RELAY_RUN_TOKEN = 'stale-token';
  t.after(() => {
    for (const [key, value] of Object.entries({ CLAUDE_CODE_SESSION_ID: before.session, GSD_RELAY_RUN_TOKEN: before.token })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  let completeReap;
  let settled = false;
  const pending = runClaudeStep({ repoRoot, command: 'help' }, {
    spawnImpl(_executable, _argv, options) {
      assert.equal(options.env.CLAUDE_CODE_SESSION_ID, undefined);
      assert.equal(options.env.GSD_RELAY_RUN_TOKEN, undefined);
      const child = new EventEmitter();
      child.pid = 123;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
    reapProcessGroupImpl: () => new Promise((resolve) => { completeReap = resolve; }),
  }).then((evidence) => { settled = true; return evidence; });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  completeReap({ reaped: true, error: null });
  assert.deepEqual((await pending).lifecycle, { reaped: true, error: null });
});

test('finishes after the drain deadline when Claude exits without closing its pipes', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter();
  child.pid = 123;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = t.mock.fn();

  let completeReap;
  const reap = t.mock.fn(() => new Promise((resolve) => { completeReap = resolve; }));
  let settled = false;
  const pending = runClaudeStep({ repoRoot: os.tmpdir(), command: 'help' }, {
    spawnImpl: () => child,
    platform: 'linux',
    reapProcessGroupImpl: reap,
  }).then((evidence) => { settled = true; return evidence; });

  child.stdout.write(JSON.stringify(successfulResult));
  child.emit('exit', 0, null);
  await Promise.resolve();
  assert.equal(reap.mock.callCount(), 1);
  assert.equal(reap.mock.calls[0].arguments[0].pid, child.pid);
  t.mock.timers.tick(9_999);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(child.stdout.destroyed, false);

  t.mock.timers.tick(1);
  child.stdout.write(`${JSON.stringify(rejected)}\n`);
  child.stderr.write('late diagnostic');
  completeReap({ reaped: true, error: null });

  assert.deepEqual(await pending, {
    exitCode: 0, signal: null, spawnError: null, result: successfulResult,
    stderr: '', limit: null, weeklyResetAt: null,
    lifecycle: { reaped: true, error: null }, timedOut: true,
  });
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.unref.mock.callCount(), 1);
  assert.equal(reap.mock.callCount(), 1);
});

test('reaps a finished child that will not close after the result drain window', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter();
  child.pid = 321;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = t.mock.fn();

  // Reaping the process group kills the lingering descendants, after which the child closes.
  const reap = t.mock.fn(() => {
    queueMicrotask(() => child.emit('close', 0, null));
    return Promise.resolve({ reaped: true, error: null });
  });
  let settled = false;
  const pending = runClaudeStep({ repoRoot: os.tmpdir(), command: 'help' }, {
    spawnImpl: () => child, platform: 'linux', reapProcessGroupImpl: reap, resultDrainMs: 5_000,
  }).then((evidence) => { settled = true; return evidence; });

  // The agent finishes (emits a terminated result line) but the child never emits 'exit'/'close'.
  child.stdout.write(`${JSON.stringify(successfulResult)}\n`);
  await Promise.resolve();
  t.mock.timers.tick(4_999);
  await Promise.resolve();
  assert.equal(reap.mock.callCount(), 0);
  assert.equal(settled, false);

  t.mock.timers.tick(1); // crosses resultDrainMs -> the backstop reaps the hung child
  const evidence = await pending;
  assert.equal(settled, true);
  assert.equal(reap.mock.callCount(), 1);
  assert.deepEqual(evidence.result, successfulResult);
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.signal, null);
});

test('force-finishes a wedged child when reaping cannot make it exit', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter();
  child.pid = 654;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = t.mock.fn();

  // Reap settles but the child never emits 'exit'/'close' (group-kill failed / unkillable).
  const reap = t.mock.fn(() => Promise.resolve({ reaped: false, error: { code: 'PROCESS_REAP_FAILED' } }));
  let settled = false;
  const pending = runClaudeStep({ repoRoot: os.tmpdir(), command: 'help' }, {
    spawnImpl: () => child, platform: 'linux', reapProcessGroupImpl: reap, resultDrainMs: 5_000,
  }).then((evidence) => { settled = true; return evidence; });

  child.stdout.write(`${JSON.stringify(successfulResult)}\n`);
  await Promise.resolve();
  t.mock.timers.tick(5_000); // resultDrainMs -> reap() (produces no exit) + arm the force-finish grace
  await Promise.resolve();
  assert.equal(reap.mock.callCount(), 1);
  assert.equal(settled, false); // still waiting on the bounded grace, not hung forever

  t.mock.timers.tick(10_000); // drainTimeoutMs grace elapses -> forced finish
  const evidence = await pending;
  assert.equal(settled, true);
  assert.deepEqual(evidence.result, successfulResult);
  assert.equal(evidence.timedOut, true);
  assert.deepEqual(evidence.lifecycle, { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } });
});

test('disables the result-drain backstop for a non-positive or non-finite window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // `undefined` is NOT in this list: it triggers the destructuring default (15s), keeping the
  // backstop active — only a non-positive or non-finite explicit value disables it.
  for (const resultDrainMs of [0, -1, Number.NaN]) {
    const child = new EventEmitter();
    child.pid = 777;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = t.mock.fn();
    const reap = t.mock.fn(() => Promise.resolve({ reaped: true, error: null }));
    let settled = false;
    const pending = runClaudeStep({ repoRoot: os.tmpdir(), command: 'help' }, {
      spawnImpl: () => child, platform: 'linux', reapProcessGroupImpl: reap, resultDrainMs,
    }).then(() => { settled = true; });

    child.stdout.write(`${JSON.stringify(successfulResult)}\n`);
    await Promise.resolve();
    t.mock.timers.tick(60_000); // far past any plausible window
    await Promise.resolve();
    assert.equal(reap.mock.callCount(), 0, `backstop must not fire for resultDrainMs=${String(resultDrainMs)}`);
    assert.equal(settled, false);

    child.emit('close', 0, null); // the real exit still resolves normally
    await pending;
  }
});

test('caps stderr and discards overlong stdout lines by UTF-8 byte length', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const pending = runClaudeStep({ repoRoot: os.tmpdir(), command: 'help' }, { spawnImpl: () => child });
  const stdoutLimit = 1_048_576;
  const stderrLimit = 16_384;

  const resultLine = JSON.stringify(successfulResult).padEnd(stdoutLimit);
  child.stdout.write(`${resultLine}\r`);
  const overlong = Buffer.from(JSON.stringify({ ...rejected, detail: 'é'.repeat(stdoutLimit / 2) }));
  child.stdout.write('\n');
  child.stdout.write(overlong.subarray(0, stdoutLimit));
  child.stdout.write(overlong.subarray(stdoutLimit));
  child.stdout.end(`\n${JSON.stringify(warning)}`);

  child.stderr.write('old diagnostic\n');
  child.stderr.write('€'.repeat(3_000));
  child.stderr.end('€'.repeat(3_000) + '!');
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('close', 0, null);

  const evidence = await pending;
  assert.deepEqual(evidence.result, successfulResult);
  assert.equal(evidence.limit, null);
  assert.equal(evidence.weeklyResetAt, weeklyResetAt);
  assert.equal(Buffer.byteLength(evidence.stderr), stderrLimit);
  assert.equal(evidence.stderr, '€'.repeat((stderrLimit - 1) / 3) + '!');
});

test('rejects invalid commands, arguments, and stage instructions before spawning', async () => {
  function spawnImpl() { assert.fail('spawned with invalid input'); }
  for (const command of ['--help', 'plan-phase; echo', 'plan-phase\r', 'plan-phase\n']) {
    await assert.rejects(runClaudeStep({ repoRoot: os.tmpdir(), command }, { spawnImpl }), /command/);
  }
  for (const args of ['4\n5', '4\r5', '4\u20285', '4\u20295', '4\0']) {
    await assert.rejects(runClaudeStep({ repoRoot: os.tmpdir(), command: 'plan-phase', args }, { spawnImpl }), /args/);
  }
  for (const instructions of ['stop\nnow', 'stop\rnow', 'stop\u2028now', 'stop\u2029now', 'stop\0now', null]) {
    await assert.rejects(runClaudeStep({ repoRoot: os.tmpdir(), command: 'plan-phase', instructions }, { spawnImpl }), /instructions/);
  }
});

test('returns sanitized spawn failure and signal evidence', async (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd relay repo '));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const step = { repoRoot, command: 'help' };
  const missing = await runClaudeStep(step, {
    spawnImpl(_executable, _argv, options) {
      return spawn(path.join(repoRoot, 'missing-claude'), [], options);
    },
  });
  assert.equal(missing.exitCode, null);
  assert.equal(missing.signal, null);
  assert.deepEqual(missing.spawnError, { code: 'ENOENT' });
  assert.equal(missing.limit, null);

  const thrown = await runClaudeStep(step, {
    spawnImpl() { throw new Error('potentially sensitive launch error'); },
  });
  assert.deepEqual(thrown, { ...missing, spawnError: { code: 'SPAWN_FAILED' } });

  const signaled = await runFixture(repoRoot, { signal: 'SIGTERM' });
  assert.equal(signaled.exitCode, null);
  assert.equal(signaled.signal, 'SIGTERM');
  assert.equal(signaled.spawnError, null);
});

test('allowed telemetry leaves the turn running and preserves its latest weekly reset', async () => {
  const evidence = await runFixture(os.tmpdir(), {
    stdout: [jsonLines(warning, allowed, {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: weeklyResetAt + 20 },
    }, successfulResult)],
  });
  assert.equal(evidence.limit, null);
  assert.deepEqual(evidence.result, successfulResult);
  assert.equal(evidence.weeklyResetAt, weeklyResetAt);

  const latest = { ...allowed, rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', resetsAt: weeklyResetAt + 1 } };
  const updated = await runFixture(os.tmpdir(), { stdout: [jsonLines(warning, latest, allowed)] });
  assert.equal(updated.weeklyResetAt, weeklyResetAt + 1);
});

test('only corroborated first-party window refusal classifies, with no generic 429 authority', async () => {
  const terminal = { type: 'result', is_error: true, api_error_status: 429 };
  const window = { type: 'rate_limit_event', rate_limit_info: {
    status: 'rejected', isUsingOverage: false, rateLimitType: 'seven_day', resetsAt: weeklyResetAt,
  } };
  const auth = { type: 'assistant', error: 'authentication_failed' };
  const cases = [
    [[window, terminal], 1, true],
    [[terminal], 1, false],
    [[window, terminal], 0, false],
    [[window, allowed, terminal], 1, false],
    [[window, auth, terminal], 1, false],
    [[window, terminal, terminal], 1, false],
    [[terminal, window], 1, false],
    [[window, successfulResult], 1, false],
    [[assistantRateLimit, rejected], 1, false],
  ];
  for (const [records, exitCode, limited] of cases) {
    const evidence = await runFixture(os.tmpdir(), { stdout: [jsonLines(...records)], exitCode });
    assert.equal(Boolean(evidence.limit), limited);
    assert.equal(evidence.quotaHint, true);
  }
});

test('parses framed records across byte splits, bad records and an unterminated result', async () => {
  const result = { ...successfulResult, result: 'plan complete ✓' };
  const stdout = Buffer.from([
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'unknown' } }),
    '{ malformed JSON',
    JSON.stringify({ type: 'unrecognized' }),
    JSON.stringify(rejected),
    JSON.stringify(result),
  ].join('\r\n'));
  const unicodeStart = stdout.indexOf(Buffer.from('✓'));
  const firstCarriageReturn = stdout.indexOf('\r');
  const chunks = [
    stdout.subarray(0, 17),
    stdout.subarray(17, firstCarriageReturn + 1),
    stdout.subarray(firstCarriageReturn + 1, unicodeStart + 1),
    stdout.subarray(unicodeStart + 1),
  ];

  const evidence = await runFixture(os.tmpdir(), { stdout: chunks });
  assert.equal(evidence.limit, null);
  assert.equal(evidence.quotaHint, true);
  assert.equal(evidence.weeklyResetAt, null);
  assert.deepEqual(evidence.result, result);
});

test('recognizes each quota sentinel in eligible failure diagnostics', async () => {
  for (const sentinel of ['USAGE LIMIT', 'rate limit', '429', 'Too Many Requests', 'RESOURCE_EXHAUSTED', 'usage_limit_reached']) {
    const stderr = await runFixture(os.tmpdir(), { stderr: `Error: ${sentinel}\n`, exitCode: 1 });
    assert.equal(stderr.limit, null);
    assert.equal(stderr.quotaHint, true, `${sentinel} in stderr`);

    const plainStdout = await runFixture(os.tmpdir(), { stdout: [`Error: ${sentinel}\n`], exitCode: 1 });
    assert.equal(plainStdout.limit, null);
    assert.equal(plainStdout.quotaHint, true, `${sentinel} in plain stdout`);

    const result = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`Error: ${sentinel}`] };
    const terminal = await runFixture(os.tmpdir(), { stdout: [jsonLines(warning, result)] });
    assert.equal(terminal.exitCode, 0);
    assert.equal(terminal.limit, null);
    assert.equal(terminal.quotaHint, true, `${sentinel} in terminal result`);
  }
});

test('uncorroborated structured evidence and quota text are diagnostic only', async () => {
  const evidence = await runFixture(os.tmpdir(), {
    stdout: [jsonLines(assistantRateLimit, rejected)], stderr: 'Error: usage limit reached\n', exitCode: 1,
  });
  assert.equal(evidence.limit, null);
  assert.equal(evidence.quotaHint, true);
});

test('legacy HTTP 429 remains diagnostic only', async () => {
  const evidence = await runFixture(os.tmpdir(), { stderr: 'API request failed with HTTP 429\n', exitCode: 1 });
  assert.equal(evidence.limit, null);
  assert.equal(evidence.quotaHint, true);
});

test('excludes ordinary output, unrelated failures, and typed auth or permission failures', async () => {
  const harmless = 'Examples: usage limit, rate limit, 429, too many requests, RESOURCE_EXHAUSTED, usage_limit_reached';
  const cases = [
    { stdout: [jsonLines({ ...successfulResult, result: harmless })], stderr: harmless },
    { stdout: [jsonLines({ ...successfulResult, result: harmless })], exitCode: 1 },
    { stdout: [jsonLines(
      { type: 'assistant', message: { content: [{ type: 'text', text: harmless }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: harmless }] } },
    )], exitCode: 1 },
    { stdout: [`{"type":"unknown","detail":"${harmless}"\n`], exitCode: 1 },
    { stdout: [jsonLines({ type: 'result', subtype: { startsWith: true }, result: harmless })], exitCode: 1 },
    { stderr: `${JSON.stringify({ example: harmless })}\n`, exitCode: 1 },
    { stderr: 'Could not open job 1429 or version 4290\n', exitCode: 1 },
    { stderr: 'Could not read .planning/phase-429.md\n', exitCode: 1 },
    { stderr: 'Error: permission denied writing .planning/phase-429.md\n', exitCode: 1 },
    { stderr: 'Authentication failed. This is not a rate limit.\n', exitCode: 1 },
    { stdout: ['This was not a usage limit.\n'], exitCode: 1 },
    { stdout: [jsonLines({ type: 'result', is_error: true, errors: ['No rate limit was reached.'] })] },
    { stderr: 'Authentication failed. Please sign in.\nPermission denied.\n', exitCode: 1 },
    { stdout: [jsonLines({ type: 'assistant', error: 'authentication_failed' })], stderr: harmless, exitCode: 1 },
    { stdout: [jsonLines({ type: 'result', is_error: true, api_error_status: 403, errors: [harmless] })], exitCode: 1 },
    { stdout: [jsonLines({ type: 'result', is_error: true, api_error_status: 529, errors: [harmless] })], exitCode: 1 },
  ];
  for (const config of cases) {
    const evidence = await runFixture(os.tmpdir(), config);
    assert.equal(evidence.limit, null, JSON.stringify(config));
  }
});


test('verify profile adds only literal approved commands and rejects unsafe rules', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = fs.mkdtempSync(path.join(root, 'checkout-'));
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ commands: ['npm test', 'node --test test/example.js'] }));
  let allow;
  const run = (stage, selectedProfile = profile) => runClaudeStep({ repoRoot: checkout, command: 'execute-phase', stage }, {
    sourceEnv: { ...process.env, GSD_RELAY_CLAUDE_VERIFY_PROFILE: selectedProfile },
    spawnImpl(_exe, argv, options) {
      allow = JSON.parse(argv[argv.indexOf('--settings') + 1]).permissions.allow;
      return spawn(process.execPath, ['-e', ''], options);
    },
  });
  await run('verify');
  assert.ok(allow.includes('Bash(npm test)'));
  await run('plan');
  assert.ok(!allow.includes('Bash(npm test)'));
  const projectProfile = path.join(checkout, 'unapproved.json');
  fs.copyFileSync(profile, projectProfile);
  assert.equal((await run('verify', projectProfile)).spawnError.code, 'CLAUDE_VERIFY_PROFILE_INVALID');
  fs.writeFileSync(profile, JSON.stringify({ commands: ['npm test; touch x'] }));
  assert.equal((await run('verify')).spawnError.code, 'CLAUDE_VERIFY_PROFILE_INVALID');
});

test('only structured result permission denials become evidence', async () => {
  const plain = await runFixture(process.cwd(), { stdout: [jsonLines({ ...successfulResult, result: 'permission denied' })] });
  assert.equal(plain.permissionDenials, undefined);
  const structured = await runFixture(process.cwd(), { stdout: [jsonLines({ ...successfulResult, permission_denials: [{ tool_name: 'Bash' }] })] });
  assert.equal(structured.permissionDenials, 1);
});
