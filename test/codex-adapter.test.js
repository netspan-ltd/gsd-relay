'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { readCodexAllowance, runCodexStep } = require('../adapters/codex');
const { selectNextStep, runPhaseLoop, EXIT_CODES } = require('../orchestrator');

const complete = { type: 'turn.completed' };
const quotaMessage = 'You’ve hit your usage limit. Try again later.';
const failure = (message) => ({ type: 'turn.failed', error: { message } });
const agent = (text) => ({ type: 'item.completed', item: { type: 'agent_message', text } });

function fixture(t, prefix = 'gsd-codex-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  const state = {
    workRemaining: true, nextPhase: '9',
    phases: [{ id: '9', hasContext: true, plans: [{ id: '09-01', wave: 1, hasSummary: false, halted: false }],
      complete: false, roadmapComplete: false, verificationStatus: 'missing' }],
  };
  return { root, state, descriptor: Object.freeze({ ...selectNextStep(state), repoRoot: root }) };
}

function fakeCli({
  records = [agent('done'), complete],
  status = 'Logged in using ChatGPT',
  exitCode = 0,
  execScript,
  probeScript = '',
  env = process.env,
} = {}) {
  const calls = [];
  return {
    calls,
    options: {
      sourceEnv: env,
      spawnImpl(program, args, options) {
        assert.equal(program, 'codex');
        calls.push({ args, options });
        let script = `require("node:fs").writeSync(2, ${JSON.stringify(status + '\n')})`;
        if (args[0] === 'sandbox') {
          script = probeScript;
        } else if (args[0] === 'exec') {
          const lines = records.map((record) => typeof record === 'string' ? record : JSON.stringify(record)).join('\n');
          script = execScript ?? `
            const lines = ${JSON.stringify(lines)};
            process.exitCode = ${exitCode};
            require("node:fs").writeSync(1, lines.slice(0, 12));
            setImmediate(() => require("node:fs").writeSync(1, lines.slice(12)));
          `;
        }
        return spawn(process.execPath, ['-e', script], options);
      },
    },
  };
}

test('native Codex executes a public relay descriptor in the canonical repository', async (t) => {
  const { root, descriptor } = fixture(t);
  const env = {
    ...process.env, OPENAI_API_KEY: 'private', CODEX_API_KEY: 'private', CODEX_ACCESS_TOKEN: 'private',
    OPENAI_BASE_URL: 'https://invalid.example', CODEX_APP_SERVER_CHATGPT_BASE_URL: 'https://invalid.example',
    CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'https://invalid.example', GIT_DIR: '/outside',
    GSD_RELAY_RUN_TOKEN: 'stale',
  };
  const cli = fakeCli({ env });
  const result = await runCodexStep(descriptor, cli.options);

  assert.equal(result.result.result, 'done');
  assert.equal(result.result.subtype, 'success');
  assert.deepEqual(result.lifecycle, { reaped: true, error: null });
  assert.equal(result.exitCode, 0);
  assert.equal(result.limit, null);
  const [login, execution] = cli.calls;
  assert.equal(cli.calls.length, 2);
  assert.deepEqual(login.args.slice(-2), ['login', 'status']);
  assert.deepEqual(execution.options.env, login.options.env);
  assert.ok(!execution.args.some((arg) => arg.startsWith('projects=')));
  for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL',
    'CODEX_APP_SERVER_CHATGPT_BASE_URL', 'CODEX_REFRESH_TOKEN_URL_OVERRIDE', 'GIT_DIR', 'GSD_RELAY_RUN_TOKEN']) {
    assert.equal(execution.options.env[name], undefined);
  }
  for (const { args, options } of cli.calls) {
    assert.equal(options.cwd, root);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.shell, undefined);
    assert.ok(args.includes('approval_policy="never"'));
    assert.ok(args.includes('model_provider="openai"'));
    assert.ok(args.includes('openai_base_url=""'));
  }
  assert.deepEqual(execution.args.slice(execution.args.indexOf('--json')), [
    '--json', '-C', root, '--sandbox', 'workspace-write', '--add-dir', path.join(root, '.git'), '--',
    `/gsd:${descriptor.command} ${descriptor.args}\n\n${descriptor.instructions}`,
  ]);
});

test('explicit relay trust reaches only the writable Codex commands for the canonical checkout', async (t) => {
  const { root, state, descriptor } = fixture(t, 'gsd codex.checkout-');
  const cli = fakeCli({
    env: { ...process.env, GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1', GSD_RELAY_CODEX_PERMISSION_PROFILE: 'local-test' },
    probeScript: 'console.log("GSD_RELAY_LOOPBACK_OK")',
  });
  const hasTrust = (call) => call.args.some((arg) => arg.startsWith('projects='));
  const scope = `projects={${JSON.stringify(root)}={trust_level="trusted"}}`;
  let reads = 0;
  const code = await runPhaseLoop({
    repoRoot: root, once: true, trustProject: true,
    readState: () => ++reads === 1 ? state : { ...state, phases: [{ ...state.phases[0], plans: [{ ...state.phases[0].plans[0], hasSummary: true }] }] },
    readHead: () => reads === 1 ? 'initial' : 'updated',
    adapters: { claude: assert.fail, codex: (step, options) => runCodexStep(step, { ...options, ...cli.options }) },
    stderr: { write() {} },
  });
  assert.equal(code, EXIT_CODES.COMPLETE);
  const [login, probe, execution] = cli.calls;
  assert.equal(cli.calls.length, 3);
  assert.equal(hasTrust(login), false);
  for (const call of [probe, execution]) {
    assert.equal(call.options.cwd, root);
    assert.deepEqual(call.args.filter((arg) => arg.startsWith('projects=')), [scope]);
    assert.ok(call.args.includes('approval_policy="never"'));
    assert.ok(call.args.includes('default_permissions="local-test"'));
  }
  await runCodexStep({ ...descriptor, command: 'help' }, { ...cli.options, trustProject: true });
  assert.equal(hasTrust(cli.calls.at(-1)), false);
});

test('Codex cancellation reaps the active login, preflight, or execution without starting another command', async (t) => {
  const { descriptor } = fixture(t);
  const expected = ['login', 'sandbox', 'exec'];
  for (const target of expected) {
    const controller = new AbortController();
    const cli = fakeCli({
      env: { ...process.env, GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1', GSD_RELAY_CODEX_PERMISSION_PROFILE: 'local-test' },
      probeScript: 'console.log("GSD_RELAY_LOOPBACK_OK")',
    });
    const commands = [];
    const result = await runCodexStep(descriptor, {
      ...cli.options, signal: controller.signal,
      spawnImpl(program, args, options) {
        const command = args.at(-2) === 'login' ? 'login' : args[0];
        commands.push(command);
        if (command !== target) return cli.options.spawnImpl(program, args, options);
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
        child.once('spawn', () => controller.abort());
        return child;
      },
    });
    assert.equal(result.cancelled, true, target);
    assert.deepEqual(result.lifecycle, { reaped: true, error: null }, target);
    assert.deepEqual(commands, expected.slice(0, expected.indexOf(target) + 1));
  }
});

test('writable Codex uses the same explicit profile selector for the loopback preflight and exec', async (t) => {
  const { descriptor, root } = fixture(t);
  const cli = fakeCli({
    env: { ...process.env, GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1', GSD_RELAY_CODEX_PERMISSION_PROFILE: 'local-test' },
    probeScript: 'console.log("GSD_RELAY_LOOPBACK_OK")',
  });
  const result = await runCodexStep(descriptor, cli.options);
  assert.equal(result.result.result, 'done');
  assert.equal(cli.calls.length, 3);
  const [, probe, execution] = cli.calls;
  assert.equal(probe.args[0], 'sandbox');
  assert.equal(execution.args[0], 'exec');
  assert.ok(probe.args.includes('default_permissions="local-test"'));
  assert.ok(execution.args.includes('default_permissions="local-test"'));
  assert.ok(!execution.args.includes('--sandbox'));
  assert.ok(execution.args.includes(path.join(root, '.git')));
  assert.equal(probe.options.cwd, root);
  assert.deepEqual(probe.options.env, execution.options.env);
  assert.match(probe.args.at(-1), /listen\(0, '127\.0\.0\.1'/);
});

test('loopback denial stops the phase loop before inference or reissue', async (t) => {
  const { root, state } = fixture(t);
  const cli = fakeCli({
    env: { ...process.env, GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1' },
    probeScript: 'console.error("GSD_RELAY_LOOPBACK_DENIED"); process.exitCode = 1',
  });
  const reports = [];
  const exit = await runPhaseLoop({
    repoRoot: root,
    readHead: () => 'same',
    readState: () => state,
    adapters: { claude: assert.fail, codex: (descriptor) => runCodexStep(descriptor, cli.options) },
    prepareReissue: assert.fail,
    onReason: (reason) => reports.push(reason),
    stderr: { write() {} },
  });
  assert.equal(exit, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(cli.calls.length, 2);
  assert.equal(cli.calls[1].args[0], 'sandbox');
  assert.ok(cli.calls[1].args.includes('sandbox_mode="workspace-write"'));
  assert.match(reports[0], /loopback bind denied/);
});

test('loopback preflight fails closed for invalid settings and unsupported or substituted probes', async (t) => {
  const { descriptor } = fixture(t);
  const profileEnv = { ...process.env, GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT: '1', GSD_RELAY_CODEX_PERMISSION_PROFILE: 'local-test' };
  for (const [env, probeScript, failure, callCount] of [
    [{ ...profileEnv, GSD_RELAY_CODEX_PERMISSION_PROFILE: 'invalid"' }, '', 'invalid setting', 1],
    [profileEnv, '', 'sandbox capability unavailable', 2],
    [profileEnv, 'console.error("permission_profile is disallowed by requirements; falling back"); console.log("GSD_RELAY_LOOPBACK_OK")',
      'permission profile replaced', 2],
  ]) {
    const cli = fakeCli({ env, probeScript });
    const result = await runCodexStep(descriptor, cli.options);
    assert.equal(result.preflightFailure, failure);
    assert.equal(cli.calls.length, callCount);
    assert.ok(cli.calls.every(({ args }) => args[0] !== 'exec'));
  }
});

test('help is read-only and missing or API-key login never starts inference', async (t) => {
  const { root } = fixture(t);
  const descriptor = { repoRoot: root, command: 'help', args: '--brief' };
  const cli = fakeCli();
  await runCodexStep(descriptor, { ...cli.options, persistSession: false });
  assert.deepEqual(cli.calls[1].args.slice(-5), ['--sandbox', 'read-only', '--ephemeral', '--', '/gsd:help --brief']);
  assert.ok(!cli.calls[1].args.includes('--add-dir'));
  for (const status of ['Not logged in', 'Logged in using an API key - private']) {
    const refused = fakeCli({ status });
    const result = await runCodexStep(descriptor, refused.options);
    assert.equal(refused.calls.length, 1);
    assert.equal(result.spawnError.code, 'CODEX_CHATGPT_LOGIN_REQUIRED');
    assert.equal(result.limit, null);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('keeps the final diagnostic excerpt when Codex returns a long message', async (t) => {
  const { descriptor } = fixture(t);
  const cli = fakeCli({ records: [agent(`first line\n${'x'.repeat(17000)}\nLast line`), complete] });
  const result = await runCodexStep(descriptor, cli.options);
  assert.match(result.result.result, /^first line/);
  assert.match(result.finalMessageTail, /Last line$/);
});

test('refuses linked metadata and malformed descriptors before launching Codex', async (t) => {
  const { root, descriptor } = fixture(t);
  const linked = path.join(root, 'linked');
  const metadata = path.join(root, 'metadata');
  execFileSync('git', ['init', '-q', '--separate-git-dir', metadata, linked], { stdio: 'ignore' });
  const cli = fakeCli();
  const result = await runCodexStep({ ...descriptor, repoRoot: linked }, cli.options);
  assert.equal(result.spawnError.code, 'CODEX_GIT_BOUNDARY');
  for (const invalid of [{ repoRoot: '' }, { command: '/gsd:help' }, { args: '9\nhelp' }, { instructions: '\0' }]) {
    await assert.rejects(runCodexStep({ ...descriptor, ...invalid }, cli.options), TypeError);
  }
  assert.equal(cli.calls.length, 0);
});

test('only source-format failed terminal events classify as subscription exhaustion', async (t) => {
  const { descriptor } = fixture(t);
  const cases = [
    [[{ type: 'error', message: quotaMessage }, failure(quotaMessage)], 1, true],
    [[failure("You've hit your usage limit. Try again later.")], 0, false],
    [[failure(quotaMessage), failure(quotaMessage)], 1, false],
    [[{ type: 'error', message: quotaMessage }, failure('HTTP 429 Too Many Requests')], 1, false],
    [[failure('You hit your spend cap set in your workspace.')], 1, false],
    [[failure('401 Unauthorized')], 1, false],
    [[{ type: 'item.completed', item: { type: 'command_execution', aggregated_output: quotaMessage } }], 1, false],
    [[agent(quotaMessage), complete], 0, false],
    [[failure(quotaMessage), complete], 1, false],
    [[failure(quotaMessage.replace('You’ve', 'Server says you’ve'))], 1, false],
  ];
  for (const [records, exitCode, limited] of cases) {
    const result = await runCodexStep(descriptor, fakeCli({ records, exitCode }).options);
    assert.equal(Boolean(result.limit), limited, JSON.stringify(records));
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.weeklyResetAt, null);
    assert.equal(result.lifecycle.reaped, true);
  }
});

test('missing success, malformed output and spawn or signal failures stay abnormal', async (t) => {
  const { descriptor } = fixture(t);
  for (const records of [[agent('partial')], [complete], ['{bad json'], [failure('transient')]]) {
    const result = await runCodexStep(descriptor, fakeCli({ records }).options);
    assert.equal(result.spawnError.code, 'CODEX_INCOMPLETE_TURN');
    assert.equal(result.limit, null);
  }
  const nonzero = await runCodexStep(descriptor, fakeCli({ exitCode: 2 }).options);
  assert.equal(nonzero.exitCode, 2);
  assert.equal(nonzero.result.subtype, 'error');

  if (process.platform !== 'win32') {
    const cli = fakeCli({ execScript: 'process.kill(process.pid, "SIGTERM")' });
    assert.equal((await runCodexStep(descriptor, cli.options)).signal, 'SIGTERM');
  }

  const cli = fakeCli();
  const result = await runCodexStep(descriptor, {
    spawnImpl(name, args, options) {
      if (args[0] === 'exec') return spawn('nonexistent-gsd-relay-codex-binary', [], options);
      return cli.options.spawnImpl(name, args, options);
    },
  });
  assert.equal(result.spawnError.code, 'ENOENT');
  assert.equal(result.exitCode, null);
  assert.equal(result.lifecycle.reaped, true);
});

test('production evidence stops reaped and unreaped failures without launching a successor', async (t) => {
  const { root, state } = fixture(t);
  const cases = [
    { records: [agent('SAFE-RESUME GATE: dirty tree'), complete], expected: EXIT_CODES.NEEDS_HUMAN },
    { records: [failure('HTTP 429')], expected: EXIT_CODES.FAIL_SAFE },
    { records: [failure(quotaMessage)], expected: EXIT_CODES.NEEDS_HUMAN },
    { records: [failure(quotaMessage)], unreaped: true, expected: EXIT_CODES.NEEDS_HUMAN },
  ];
  for (const scenario of cases) {
    let reapedExec = false;
    const cli = fakeCli({ records: scenario.records, exitCode: scenario.records.some(e => e.type === 'turn.failed') ? 1 : 0 });
    const result = await runPhaseLoop({
      repoRoot: root,
      once: true,
      readState: () => state,
      readHead: () => 'before',
      stderr: { write() {} },
      prepareReissue: () => ({ allowed: true }),
      adapters: {
        codex(step) {
          return runCodexStep(step, {
            ...cli.options,
            async reapProcessGroupImpl() {
              if (cli.calls.at(-1).args[0] === 'exec') {
                reapedExec = !scenario.unreaped;
                if (scenario.unreaped) return { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } };
              }
              return { reaped: true, error: null };
            },
          });
        },
        claude() { assert.fail('unexpected successor launch'); },
      },
    });
    assert.equal(result, scenario.expected);
    assert.equal(reapedExec, !scenario.unreaped);
  }
});

test('Codex preserves the terminal record when exit is followed by a drain deadline', { timeout: 3000 }, async (t) => {
  const { descriptor } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    pid: 123, exitCode: 1, stdout: new PassThrough(), stderr: new PassThrough(), unref: t.mock.fn(),
  });
  const terminalMessage = 'Fixture terminal failure';
  const reap = t.mock.fn(async () => ({ reaped: true, error: null }));
  let settled = false;
  const pending = runCodexStep(descriptor, {
    platform: 'linux',
    reapProcessGroupImpl: reap,
    spawnImpl(program, args) {
      assert.equal(program, 'codex');
      if (args[0] === 'exec') {
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify(failure(terminalMessage))}\n`);
          child.emit('exit', child.exitCode, null);
        });
        return child;
      }
      assert.deepEqual(args.slice(-2), ['login', 'status']);
      const login = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
      queueMicrotask(() => {
        login.stdout.end('Logged in using ChatGPT\n');
        login.emit('close', 0, null);
      });
      return login;
    },
  }).then((result) => { settled = true; return result; });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reap.mock.callCount(), 1);
  t.mock.timers.tick(9_999);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(child.stdout.destroyed, false);

  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 1);
  assert.equal(result.result?.error, terminalMessage);
  assert.equal(result.lifecycle.reaped, true);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.unref.mock.callCount(), 1);
  assert.equal(reap.mock.callCount(), 1);
});

function allowanceCli(reply, { status, reaped = true } = {}) {
  const cli = fakeCli({ status });
  const messages = [];
  const appPid = 456;
  let cleaned = false;
  return {
    calls: cli.calls,
    messages,
    get cleaned() { return cleaned; },
    options: {
      spawnImpl(program, args, options) {
        if (args[0] !== 'app-server') return cli.options.spawnImpl(program, args, options);
        cli.calls.push({ args, options });
        const child = Object.assign(new EventEmitter(), {
          pid: appPid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        });
        createInterface({ input: child.stdin }).on('line', (line) => {
          const message = JSON.parse(line);
          messages.push(message.method);
          if (message.id === 1) {
            child.stdout.write('{"method":"account/updated","params":{"id":"private"}}\n{"id":1,');
            child.stdout.write('"result":{"userAgent":"private"}}\n');
          }
          if (message.id === 2) {
            child.stdout.write('{"id":99,"result":{}}\n{"method":"account/rateLimits/updated","params":{}}\n');
            const record = JSON.stringify({ id: 2, ...reply });
            child.stdout.write(record.slice(0, 14));
            child.stdout.write(record.slice(14) + '\n');
          }
        });
        child.stdin.on('end', () => {
          child.stdout.end();
          child.stderr.end();
          child.stdout.once('end', () => child.emit('close', 0, null));
        });
        return child;
      },
      async reapProcessGroupImpl({ pid }) {
        if (pid === appPid) cleaned = true;
        return pid === appPid && !reaped
          ? { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } }
          : { reaped: true, error: null };
      },
    },
  };
}

test('allowance reads the matching first-party response and reaps independently of exhaustion', async (t) => {
  const { root } = fixture(t);
  const cli = allowanceCli({
    result: {
      accountId: 'private',
      rateLimits: { primary: { usedPercent: 6 } },
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1_800_000_000 },
          secondary: { usedPercent: 42 } },
      },
    },
  });
  const allowance = await readCodexAllowance(root, cli.options);
  assert.deepEqual(cli.messages, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.deepEqual(cli.calls[0].options.env, cli.calls[1].options.env);
  assert.ok(cli.calls[1].args.includes('model_provider="openai"'));
  assert.deepEqual(cli.calls[1].args.slice(-2), ['--listen', 'stdio://']);
  assert.equal(cli.calls[1].options.cwd, root);
  assert.equal(cli.cleaned, true);
  assert.deepEqual(allowance, {
    available: true,
    primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 42, windowDurationMins: null, resetsAt: null },
    weeklyResetAt: 1_800_000_000,
    lifecycle: { reaped: true, error: null },
  });

  const partial = allowanceCli({ result: { rateLimits: { secondary: { usedPercent: 99, resetsAt: 1_800_000_000 } } } });
  const withoutWeekly = await readCodexAllowance(root, partial.options);
  assert.equal(withoutWeekly.available, true);
  assert.equal(withoutWeekly.primary, null);
  assert.equal(withoutWeekly.weeklyResetAt, null);
});

test('allowance errors, malformed or unrelated windows and unconfirmed cleanup stay unavailable', async (t) => {
  const { root } = fixture(t);
  for (const reply of [
    { error: { message: 'private' } },
    { result: { rateLimits: {} } },
    { result: { rateLimits: { primary: { usedPercent: 101 } } } },
    { result: { rateLimits: { primary: { usedPercent: 9, windowDurationMins: 1.5 } } } },
    { result: { rateLimits: { primary: { usedPercent: 9, resetsAt: 1_800_000_000_000 } } } },
    { result: { rateLimits: { limitId: 'other', primary: { usedPercent: 5 } } } },
  ]) {
    const cli = allowanceCli(reply);
    const status = await readCodexAllowance(root, cli.options);
    assert.equal(status.available, false);
    assert.equal(status.reason, 'unavailable');
    assert.equal(cli.cleaned, true);
    assert.doesNotMatch(JSON.stringify(status), /private/);
  }
  const invalidLogin = allowanceCli({}, { status: 'Not logged in' });
  assert.equal((await readCodexAllowance(root, invalidLogin.options)).reason, 'chatgpt-login');
  assert.equal(invalidLogin.calls.length, 1);
  const badCleanup = allowanceCli({ result: { rateLimits: { primary: { usedPercent: 42 } } } }, { reaped: false });
  assert.equal((await readCodexAllowance(root, badCleanup.options)).reason, 'cleanup');
});

test('allowance deadline reaps an app-server that never responds', { timeout: 3000 }, async (t) => {
  const { root } = fixture(t);
  const cli = fakeCli();
  const status = await readCodexAllowance(root, {
    timeoutMs: 100,
    spawnImpl(program, args, options) {
      if (args[0] === 'app-server') return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
      return cli.options.spawnImpl(program, args, options);
    },
  });
  assert.equal(status.available, false);
  assert.equal(status.reason, 'timeout');
  assert.deepEqual(status.lifecycle, { reaped: true, error: null });
});
