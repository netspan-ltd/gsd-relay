'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { freshSessionEnvironment, runtimeSpawnOptions, reapProcessGroup } = require('../process-lifecycle.js');

function esrch() {
  return Object.assign(new Error('gone'), { code: 'ESRCH' });
}

test('creates a fresh environment without mutating the source and owns POSIX groups', () => {
  const source = { CLAUDE_CODE_SESSION_ID: 'stale', GSD_RELAY_RUN_TOKEN: 'owned', CLAUDE_CODE_OAUTH_TOKEN: 'login' };
  assert.deepEqual(freshSessionEnvironment(source), { CLAUDE_CODE_OAUTH_TOKEN: 'login' });
  assert.deepEqual(source, { CLAUDE_CODE_SESSION_ID: 'stale', GSD_RELAY_RUN_TOKEN: 'owned', CLAUDE_CODE_OAUTH_TOKEN: 'login' });
  assert.deepEqual(runtimeSpawnOptions('linux'), { detached: true });
  assert.deepEqual(runtimeSpawnOptions('win32'), {});
});

test('reaps only the owned POSIX group with bounded TERM then KILL escalation', async () => {
  const calls = [];
  const delays = [];
  const kill = (target, signal) => {
    calls.push([target, signal]);
    if (signal === 0 && calls.length === 5) throw esrch();
  };
  const result = await reapProcessGroup({ pid: 42, platform: 'linux', dependencies: {
    kill, delayImpl: async (milliseconds) => delays.push(milliseconds), graceMs: 1, killGraceMs: 2,
  } });
  assert.deepEqual(result, { reaped: true, error: null });
  assert.deepEqual(calls, [[-42, 0], [-42, 'SIGTERM'], [-42, 0], [-42, 'SIGKILL'], [-42, 0]]);
  assert.deepEqual(delays, [1, 2]);
});

test('retries when the POSIX group is still visible on the first probe after SIGKILL', async () => {
  const calls = [];
  const delays = [];
  const kill = (target, signal) => {
    calls.push([target, signal]);
    if (signal === 0 && calls.length === 6) throw esrch();
  };
  const result = await reapProcessGroup({ pid: 42, platform: 'linux', dependencies: {
    kill, delayImpl: async (milliseconds) => delays.push(milliseconds), graceMs: 1, killGraceMs: 2,
  } });
  assert.deepEqual(result, { reaped: true, error: null });
  assert.deepEqual(calls, [[-42, 0], [-42, 'SIGTERM'], [-42, 0], [-42, 'SIGKILL'], [-42, 0], [-42, 0]]);
  assert.deepEqual(delays, [1, 2, 100]);
});

test('fails after the POSIX liveness retry budget if the group remains visible', async () => {
  const signals = [];
  const delays = [];
  const result = await reapProcessGroup({ pid: 42, platform: 'linux', dependencies: {
    kill: (_target, signal) => signals.push(signal),
    delayImpl: async (milliseconds) => delays.push(milliseconds),
  } });
  assert.deepEqual(result, { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } });
  assert.deepEqual(signals, [0, 'SIGTERM', 0, 'SIGKILL', 0, 0, 0, 0, 0]);
  assert.deepEqual(delays, [100, 100, 100, 200, 300, 300]);
});

test('treats an absent POSIX group as reaped and sanitizes other lifecycle failures', async () => {
  const absent = await reapProcessGroup({ pid: 7, platform: 'linux', dependencies: { kill: () => { throw esrch(); } } });
  assert.deepEqual(absent, { reaped: true, error: null });
  const failed = await reapProcessGroup({ pid: 7, platform: 'linux', dependencies: {
    kill: () => { throw Object.assign(new Error('private diagnostic'), { code: 'EPERM' }); },
  } });
  assert.deepEqual(failed, { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } });
});

function taskkillChild({ code, diagnostics = '' }) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  queueMicrotask(() => {
    child.stderr.end(diagnostics);
    child.stdout.end();
    child.emit('close', code, null);
  });
  return child;
}

test('uses shell-free taskkill on Windows and awaits successful tree termination', async () => {
  let launch;
  const result = await reapProcessGroup({ pid: 99, platform: 'win32', dependencies: {
    spawnImpl(executable, argv, options) {
      launch = { executable, argv, options };
      return taskkillChild({ code: 0 });
    },
  } });
  assert.deepEqual(result, { reaped: true, error: null });
  assert.equal(launch.executable, 'taskkill.exe');
  assert.deepEqual(launch.argv, ['/PID', '99', '/T', '/F']);
  assert.equal(launch.options.windowsHide, true);
  assert.ok(!launch.options.shell);
  assert.deepEqual(launch.options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('treats a documented Windows missing process as already reaped', async () => {
  const result = await reapProcessGroup({ pid: 99, platform: 'win32', dependencies: {
    spawnImpl: () => taskkillChild({ code: 128, diagnostics: 'ERROR: The process was not found.\n' }),
  } });
  assert.deepEqual(result, { reaped: true, error: null });
});

test('sanitizes a Windows taskkill error', async () => {
  const result = await reapProcessGroup({ pid: 99, platform: 'win32', dependencies: {
    spawnImpl: () => taskkillChild({ code: 1, diagnostics: 'private details' }),
  } });
  assert.deepEqual(result, { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } });
});

