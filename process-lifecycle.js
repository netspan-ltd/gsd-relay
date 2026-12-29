'use strict';

const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const freshSessionKeys = new Set(['CLAUDE_CODE_SESSION_ID', 'GSD_RELAY_RUN_TOKEN']);

function freshSessionEnvironment(sourceEnv) {
  if (!sourceEnv || typeof sourceEnv !== 'object') throw new TypeError('sourceEnv must be an object');
  return Object.fromEntries(Object.entries(sourceEnv).filter(([key]) => !freshSessionKeys.has(key)));
}

function runtimeSpawnOptions(platform = process.platform) {
  return platform === 'win32' ? {} : { detached: true };
}

function lifecycleError() {
  return { reaped: false, error: { code: 'PROCESS_REAP_FAILED' } };
}

function isAlreadyReaped(error) {
  return error?.code === 'ESRCH';
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

async function reapPosixGroup(pid, { kill, delayImpl, graceMs, killGraceMs }) {
  const group = -pid;
  try {
    kill(group, 0);
  } catch (error) {
    return isAlreadyReaped(error) ? { reaped: true, error: null } : lifecycleError();
  }

  try {
    kill(group, 'SIGTERM');
  } catch (error) {
    return isAlreadyReaped(error) ? { reaped: true, error: null } : lifecycleError();
  }
  await delayImpl(graceMs);

  try {
    kill(group, 0);
  } catch (error) {
    return isAlreadyReaped(error) ? { reaped: true, error: null } : lifecycleError();
  }

  try {
    kill(group, 'SIGKILL');
  } catch (error) {
    return isAlreadyReaped(error) ? { reaped: true, error: null } : lifecycleError();
  }
  // Killed descendants can keep the group visible until their parents reap them.
  for (const waitMs of [killGraceMs, 100, 200, 300, 300]) {
    await delayImpl(waitMs);
    try {
      kill(group, 0);
    } catch (error) {
      return isAlreadyReaped(error) ? { reaped: true, error: null } : lifecycleError();
    }
  }
  return lifecycleError();
}

function taskkillMissing(code, diagnostics) {
  return code === 128 && /(?:not found|no running instance|does not exist)/i.test(diagnostics);
}

function reapWindowsTree(pid, { spawnImpl }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve(lifecycleError());
      return;
    }
    if (!child || typeof child.once !== 'function') {
      resolve(lifecycleError());
      return;
    }

    let diagnostics = '';
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.setEncoding?.('utf8');
      stream.on('data', (chunk) => { diagnostics += chunk; });
    }
    child.once('error', () => resolve(lifecycleError()));
    child.once('close', (code) => {
      resolve(code === 0 || taskkillMissing(code, diagnostics) ? { reaped: true, error: null } : lifecycleError());
    });
  });
}

async function reapProcessGroup({ pid, platform = process.platform, dependencies = {} }) {
  if (!validPid(pid)) return lifecycleError();
  if (platform === 'win32') return reapWindowsTree(pid, { spawnImpl: dependencies.spawnImpl ?? spawn });
  return reapPosixGroup(pid, {
    kill: dependencies.kill ?? process.kill,
    delayImpl: dependencies.delayImpl ?? delay,
    graceMs: dependencies.graceMs ?? 100,
    killGraceMs: dependencies.killGraceMs ?? 100,
  });
}

module.exports = { freshSessionEnvironment, runtimeSpawnOptions, reapProcessGroup };
