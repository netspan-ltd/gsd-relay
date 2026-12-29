'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: yieldToSignals } = require('node:timers/promises');
const { freshSessionEnvironment, runtimeSpawnOptions, reapProcessGroup } = require('../process-lifecycle.js');

const localTimeoutMs = 10_000;
const diagnosticLimit = 16_384;
const loopbackMarker = 'GSD_RELAY_LOOPBACK_OK';
const loopbackProgram = `
  const server = require('node:net').createServer();
  server.once('error', (error) => {
    if (error.code === 'EPERM' || error.code === 'EACCES') console.error('GSD_RELAY_LOOPBACK_DENIED');
    process.exitCode = 1;
  });
  server.listen(0, '127.0.0.1', () => server.close(() => console.log('${loopbackMarker}')));
`;
const profileReplacement = /permission[ _]profile.*(?:replac|falling back)|(?:ignoring|overriding).*default_permissions/i;
const jsonLineLimit = 1_048_576;
const subscriptionConfig = [
  '--config', 'approval_policy="never"',
  '--config', 'model_provider="openai"',
  '--config', 'openai_base_url=""',
  '--config', 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
];
const authOverrides = new Set([
  'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_AUTH',
  'CODEX_APP_SERVER_CHATGPT_BASE_URL', 'CODEX_APP_SERVER_LOGIN_ISSUER',
  'CODEX_AGENT_IDENTITY_AUTHAPI_BASE_URL', 'CODEX_AGENT_IDENTITY_JWKS_BASE_URL',
  'CODEX_REFRESH_TOKEN_URL_OVERRIDE', 'CODEX_REVOKE_TOKEN_URL_OVERRIDE',
  'CODEX_OSS_BASE_URL', 'CODEX_EXEC_SERVER_URL', 'CODEX_THREAD_ID',
  'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
]);

function codexSubscriptionEnvironment(sourceEnv) {
  const env = freshSessionEnvironment(sourceEnv);
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (/^(?:OPENAI_|CHATGPT_|CODEX_EXEC_SERVER_)/.test(name) || authOverrides.has(name)) delete env[key];
    if (name === 'CODEX_HOME' && env[key]) env[key] = path.resolve(env[key]);
  }
  return env;
}

function evidence() {
  return {
    exitCode: null,
    signal: null,
    spawnError: null,
    result: null,
    stderr: '',
    limit: null,
    weeklyResetAt: null,
    lifecycle: { reaped: true, error: null },
  };
}

function spawnFailure(error) {
  return { code: /^[A-Z][A-Z0-9_]{0,39}$/.test(error?.code ?? '') ? error.code : 'CODEX_SPAWN_FAILED' };
}

function collectCodex(args, { cwd, env, onLine, output, onStart }, {
  spawnImpl = spawn,
  platform = process.platform,
  reapProcessGroupImpl = reapProcessGroup,
  lifecycleDependencies,
  timeoutMs,
  signal: abortSignal,
  checkInterruption = () => abortSignal?.aborted,
} = {}) {
  const result = evidence();
  if (checkInterruption()) return Promise.resolve({ ...result, cancelled: true });
  let child;
  try {
    child = spawnImpl('codex', args, {
      cwd, env, stdio: [onStart ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true, ...runtimeSpawnOptions(platform),
    });
  } catch (error) {
    result.spawnError = spawnFailure(error);
    return Promise.resolve(result);
  }

  return new Promise((resolve) => {
    let finished = false;
    let reaping;
    let drainDeadline;
    const reap = () => {
      if (!reaping && Number.isSafeInteger(child.pid) && child.pid > 0) {
        reaping = Promise.resolve()
          .then(() => reapProcessGroupImpl({ pid: child.pid, platform, dependencies: lifecycleDependencies }))
          .catch(() => ({ reaped: false, error: { code: 'PROCESS_REAP_FAILED' } }));
      }
      return reaping;
    };
    const finish = async (code, signal, interrupted = false) => {
      if (finished) return;
      finished = true;
      abortSignal?.removeEventListener('abort', abort);
      clearTimeout(deadline);
      clearTimeout(drainDeadline);
      result.exitCode = result.spawnError ? null : code;
      result.signal = signal;
      result.lifecycle = await reap() ?? result.lifecycle;
      if (interrupted) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
      }
      resolve(result);
    };
    const expire = () => {
      result.timedOut = true;
      void finish(child.exitCode ?? null, child.signalCode ?? null, true);
    };
    const deadline = timeoutMs === undefined ? undefined : setTimeout(expire, timeoutMs);
    const abort = () => { result.cancelled = true; void finish(null, null, true); };
    abortSignal?.addEventListener('abort', abort, { once: true });
    if (abortSignal?.aborted) abort();
    child.once('error', (error) => { result.spawnError = spawnFailure(error); });
    child.once('exit', () => {
      if (finished) return;
      // Descendants holding stdout or stderr open can prevent the close event.
      if (platform !== 'win32') void reap();
      drainDeadline = setTimeout(expire, localTimeoutMs);
    });
    child.once('close', (code, signal) => { void finish(code, signal); });

    if (onLine && child.stdout) readJsonLines(child.stdout, (record) => {
      if (!finished) onLine(record, child);
    });
    if (output && child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', output);
    }
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (!finished) result.stderr = (result.stderr + chunk).slice(-diagnosticLimit);
    });
    if (onStart) {
      child.stdin.on('error', () => { child.stdin.destroy(); });
      onStart(child);
    }
  });
}

function readJsonLines(stream, onRecord) {
  let pending = '';
  let overlong = false;
  function emit() {
    let record;
    if (!overlong && pending.trim()) {
      try { record = JSON.parse(pending); } catch { /* Ignore non-JSON diagnostics. */ }
    }
    pending = '';
    overlong = false;
    if (record && typeof record === 'object' && !Array.isArray(record)) onRecord(record);
  }

  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset);
      const end = newline === -1 ? chunk.length : newline;
      if (pending.length + end - offset > jsonLineLimit) overlong = true;
      if (!overlong) pending += chunk.slice(offset, end);
      if (newline === -1) break;
      emit();
      offset = newline + 1;
    }
  });
  stream.on('end', emit);
}

function normalExit(result) {
  return result.exitCode === 0 && !result.signal && !result.spawnError && !result.timedOut &&
    result.lifecycle.reaped && !result.lifecycle.error;
}

async function checkCodexLogin(cwd, sourceEnv, dependencies = {}) {
  const env = codexSubscriptionEnvironment(sourceEnv);
  let stdout = '';
  const result = await collectCodex([...subscriptionConfig, 'login', 'status'], {
    cwd, env, output: (chunk) => { stdout = (stdout + chunk).slice(-diagnosticLimit); },
  }, { ...dependencies, timeoutMs: localTimeoutMs });
  return {
    authenticated: normalExit(result) && /^Logged in using ChatGPT\r?$/m.test(`${stdout}\n${result.stderr}`),
    lifecycle: result.lifecycle,
    spawnError: result.spawnError,
  };
}

function canonicalGitRoot(repoRoot, env, writable) {
  const root = fs.realpathSync(path.resolve(repoRoot));
  function gitPath(args) {
    const result = spawnSync('git', ['rev-parse', '--path-format=absolute', ...args], {
      cwd: root, env, encoding: 'utf8', timeout: localTimeoutMs, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.status !== 0) throw new Error('Git inspection failed');
    return fs.realpathSync(result.stdout.replace(/\r?\n$/, ''));
  }
  if (gitPath(['--show-toplevel']) !== root) throw new Error('Git root mismatch');
  if (!writable) return { root, gitDir: null };

  const gitDir = path.join(root, '.git');
  if (!fs.lstatSync(gitDir).isDirectory() || gitPath(['--absolute-git-dir']) !== gitDir ||
      gitPath(['--git-common-dir']) !== gitDir) {
    throw new Error('Unsupported Git metadata layout');
  }
  return { root, gitDir };
}

// The first sentence comes from the 0.177.4 UsageLimitReached display implementation.
const subscriptionExhausted = /^You['’]ve hit your usage limit\.(?: |$)/;

function codexTrustConfig(root, trusted) {
  // A TOML table preserves the path as one key, including dots and spaces.
  return trusted
    ? ['--config', `projects={${JSON.stringify(root).replace(/\x7f/g, '\\u007f')}={trust_level="trusted"}}`]
    : [];
}

function codexExecArgs({ root, gitDir, command, args, instructions, trustProject, profileConfig = [], persistSession }) {
  const trustConfig = codexTrustConfig(root, trustProject === true && !!gitDir);
  const prompt = `/gsd:${command}${args ? ` ${args}` : ''}${instructions ? `\n\n${instructions}` : ''}`;
  return [
    'exec', ...subscriptionConfig, ...trustConfig, ...profileConfig, '--json', '-C', root,
    ...(profileConfig.length ? [] : ['--sandbox', gitDir ? 'workspace-write' : 'read-only']),
    ...(gitDir ? ['--add-dir', gitDir] : []),
    ...(persistSession ? [] : ['--ephemeral']),
    '--', prompt,
  ];
}

async function runCodexStep({ repoRoot, command, args = '', instructions = '' }, {
  sourceEnv = process.env,
  persistSession = true,
  trustProject = false,
  ...dependencies
} = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
    throw new TypeError('repoRoot must be a repository path');
  }
  if (typeof command !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(command)) {
    throw new TypeError('command must be a native GSD command suffix');
  }
  if (typeof args !== 'string' || /[\r\n\u2028\u2029\0]/.test(args)) {
    throw new TypeError('args must be a single line of GSD arguments');
  }
  if (typeof instructions !== 'string' || /[\r\n\u2028\u2029\0]/.test(instructions)) {
    throw new TypeError('instructions must be a single line of stage guidance');
  }

  const env = codexSubscriptionEnvironment(sourceEnv);
  let location;
  try {
    location = canonicalGitRoot(repoRoot, env, command !== 'help');
  } catch {
    return { ...evidence(), spawnError: { code: 'CODEX_GIT_BOUNDARY' } };
  }
  const { root, gitDir } = location;
  if (dependencies.signal) await yieldToSignals();
  if (dependencies.signal?.aborted) return { ...evidence(), cancelled: true };
  const login = await checkCodexLogin(root, env, dependencies);
  if (dependencies.signal?.aborted) return { ...evidence(), cancelled: true, lifecycle: login.lifecycle };
  if (!login.authenticated) {
    return { ...evidence(), lifecycle: login.lifecycle, spawnError: login.spawnError ?? { code: 'CODEX_CHATGPT_LOGIN_REQUIRED' } };
  }

  const enabled = sourceEnv.GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT;
  const profile = sourceEnv.GSD_RELAY_CODEX_PERMISSION_PROFILE;
  const stopPreflight = (reason) => ({ ...evidence(), preflightFailure: reason });
  if (gitDir && ((enabled !== undefined && enabled !== '1') ||
      (profile !== undefined && (enabled !== '1' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profile))))) {
    return stopPreflight('invalid setting');
  }
  const profileConfig = profile && gitDir ? ['--config', `default_permissions="${profile}"`] : [];
  const trustConfig = codexTrustConfig(root, trustProject === true && !!gitDir);
  if (gitDir && enabled === '1') {
    let stdout = '';
    const probe = await collectCodex(['sandbox', ...subscriptionConfig,
      ...trustConfig,
      ...(profile ? profileConfig : ['--config', 'sandbox_mode="workspace-write"']),
      '--', process.execPath, '-e', loopbackProgram], {
      cwd: root, env, output: (chunk) => { stdout = (stdout + chunk).slice(-diagnosticLimit); },
    }, { ...dependencies, timeoutMs: localTimeoutMs });
    if (dependencies.signal?.aborted) return { ...evidence(), cancelled: true, lifecycle: probe.lifecycle };
    if (!probe.lifecycle.reaped || probe.lifecycle.error) return { ...stopPreflight('unsafe cleanup'), lifecycle: probe.lifecycle };
    if (probe.timedOut) return stopPreflight('timeout');
    if (profile && profileReplacement.test(probe.stderr)) return stopPreflight('permission profile replaced');
    if (probe.stderr.split(/\r?\n/).includes('GSD_RELAY_LOOPBACK_DENIED')) return stopPreflight('loopback bind denied');
    if (!normalExit(probe) || !stdout.split(/\r?\n/).includes(loopbackMarker)) {
      return stopPreflight('sandbox capability unavailable');
    }
  }

  const cliArgs = codexExecArgs({ root, gitDir, command, args, instructions, trustProject, profileConfig, persistSession });

  let completed = false;
  let failed = false;
  let terminalCount = 0;
  let nonQuotaError = false;
  let failureMessage;
  let agentMessage;
  let finalMessageTail;
  const result = await collectCodex(cliArgs, {
    cwd: root, env,
    onLine(event) {
      if (event.type === 'error' && !subscriptionExhausted.test(event.message ?? '')) nonQuotaError = true;
      if (event.type === 'turn.completed' || event.type === 'turn.failed') terminalCount++;
      if (event.type === 'turn.completed') completed = true;
      if (event.type === 'turn.failed') {
        failed = true;
        failureMessage = typeof event.error?.message === 'string'
          ? event.error.message.slice(0, diagnosticLimit) : undefined;
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' &&
          typeof event.item.text === 'string') {
        agentMessage = event.item.text.slice(0, diagnosticLimit);
        finalMessageTail = event.item.text.length > diagnosticLimit
          ? event.item.text.slice(-diagnosticLimit) : undefined;
      }
    },
  }, dependencies);

  const success = normalExit(result) && terminalCount === 1 && completed && !failed && Boolean(agentMessage?.trim());
  if (terminalCount === 1 && failed && !completed && !nonQuotaError && result.exitCode === 1 && result.lifecycle?.reaped === true &&
      !result.spawnError && !result.signal && !result.timedOut && !result.cancelled &&
      subscriptionExhausted.test(failureMessage ?? '')) {
    result.limit = { source: 'codex_turn_failed' };
  }
  if (agentMessage || failureMessage) {
    result.result = {
      type: 'result', subtype: success ? 'success' : 'error', is_error: !success,
      result: agentMessage, error: failureMessage,
    };
  }
  if (finalMessageTail !== undefined) result.finalMessageTail = finalMessageTail;
  if (!success && result.exitCode === 0 && !result.spawnError) {
    result.spawnError = { code: 'CODEX_INCOMPLETE_TURN' };
  }
  return result;
}

function normalizeWindow(window) {
  if (window == null) return null;
  const { usedPercent, windowDurationMins = null, resetsAt = null } = window;
  if (!Number.isInteger(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
      (windowDurationMins !== null && (!Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0)) ||
      (resetsAt !== null && (!Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > 253_402_300_799))) {
    return undefined;
  }
  return { usedPercent, windowDurationMins, resetsAt };
}

function normalizeAllowance(result) {
  const snapshot = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!snapshot || (snapshot.limitId != null && snapshot.limitId !== 'codex')) return null;
  const primary = normalizeWindow(snapshot.primary);
  const secondary = normalizeWindow(snapshot.secondary);
  if (primary === undefined || secondary === undefined || (!primary && !secondary)) return null;
  const weekly = [primary, secondary].filter((window) => window?.windowDurationMins === 7 * 24 * 60);
  return { primary, secondary, weeklyResetAt: weekly.length === 1 ? weekly[0].resetsAt : null };
}

async function readCodexAllowance(repoRoot, {
  sourceEnv = process.env,
  timeoutMs = localTimeoutMs,
  ...dependencies
} = {}) {
  const env = codexSubscriptionEnvironment(sourceEnv);
  const login = await checkCodexLogin(repoRoot, env, dependencies);
  if (!login.authenticated) {
    return { available: false, reason: 'chatgpt-login', lifecycle: login.lifecycle };
  }

  function send(child, message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  let awaiting = 1;
  let allowance = null;
  const result = await collectCodex(['app-server', ...subscriptionConfig, '--listen', 'stdio://'], {
    cwd: repoRoot, env,
    onStart(child) {
      send(child, { id: 1, method: 'initialize', params: { clientInfo: { name: 'gsd-relay', version: '0.1.0' } } });
    },
    onLine(event, child) {
      if (awaiting === null || event.id !== awaiting || event.method !== undefined) return;
      if (awaiting === 1 && !event.error && event.result && typeof event.result === 'object') {
        awaiting = 2;
        send(child, { method: 'initialized' });
        send(child, { id: 2, method: 'account/rateLimits/read' });
        return;
      }
      if (awaiting === 2 && !event.error) allowance = normalizeAllowance(event.result);
      awaiting = null;
      child.stdin.end();
    },
  }, { ...dependencies, timeoutMs });

  const { lifecycle } = result;
  if (!lifecycle.reaped || lifecycle.error) return { available: false, reason: 'cleanup', lifecycle };
  if (result.timedOut) return { available: false, reason: 'timeout', lifecycle };
  if (!normalExit(result) || !allowance) return { available: false, reason: 'unavailable', lifecycle };
  return { available: true, ...allowance, lifecycle };
}

module.exports = { codexExecArgs, checkCodexLogin, codexSubscriptionEnvironment, readCodexAllowance, runCodexStep };
