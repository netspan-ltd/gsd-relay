'use strict';

const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: yieldToSignals } = require('node:timers/promises');
const { freshSessionEnvironment, runtimeSpawnOptions, reapProcessGroup } = require('../process-lifecycle.js');

const drainTimeoutMs = 10_000;
const diagnosticLimit = 16_384;
const jsonLineLimit = 1_048_576;
const paidCredentialOverrides = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]);
const gitOverrides = new Set([
  'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
]);

const unattendedInstructions = [
  'Run this GSD command unattended from the current repository.',
  'Apply routine defaults allowed by the workflow and continue without asking for routine decisions.',
  'Follow GSD safety gates and report any blocker that requires a human decision.',
].join(' ');

const quotaSentinel = /\b(?:usage limit|rate limit|too many requests|RESOURCE_EXHAUSTED|usage_limit_reached)\b/i;
const quotaStatus = /(?:^\s*(?:error:\s*)?|\b(?:http(?:\/\d+(?:\.\d+)?)?|status(?: code)?|api error)\s*[:=]?\s+)429(?=$|\s|[:),]|\.(?:\s|$))/i;
const unrelatedFailure = /\b(?:authentication failed|permission denied|access denied|unauthorized|forbidden)\b/i;
const negatedQuota = /\b(?:no|not(?: an?| due to an?)?)\s+(?:usage limit|rate limit|too many requests|resource_exhausted|usage_limit_reached)\b/i;
const authenticationErrors = new Set([
  'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold',
  'billing_error', 'cloud_credential_error', 'permission_denied',
]);

function claudeSubscriptionEnvironment(sourceEnv = process.env) {
  const env = freshSessionEnvironment(sourceEnv);
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (paidCredentialOverrides.has(name) || gitOverrides.has(name)) delete env[key];
  }
  return env;
}

function readBoundedLines(stream, onLine) {
  let pending = '';
  let pendingBytes = 0;
  let overlong = false;
  let trailingCR = false;

  function emit() {
    if (!overlong && pending) onLine(pending);
    pending = '';
    pendingBytes = 0;
    overlong = false;
  }

  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const newline = /\r\n?|\n/g;
    // Treat a CRLF split across chunks as a single delimiter.
    let offset = trailingCR && chunk.startsWith('\n') ? 1 : 0;
    newline.lastIndex = offset;
    trailingCR = chunk.endsWith('\r');
    while (offset < chunk.length) {
      const match = newline.exec(chunk);
      const end = match?.index ?? chunk.length;
      if (!overlong) {
        const segment = chunk.slice(offset, end);
        pendingBytes += Buffer.byteLength(segment);
        overlong = pendingBytes > jsonLineLimit;
        pending = overlong ? '' : pending + segment;
      }
      if (!match) break;
      emit();
      offset = newline.lastIndex;
    }
  });
  stream.on('end', emit);
  return emit;
}

function diagnosticTail(text) {
  if (Buffer.byteLength(text) <= diagnosticLimit) return text;
  const bytes = Buffer.from(text);
  let start = bytes.length - diagnosticLimit;
  // Skip continuation bytes if the cutoff falls inside a UTF-8 character.
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', start);
}

function verificationCommands(sourceEnv, stage, repoRoot) {
  const file = sourceEnv.GSD_RELAY_CLAUDE_VERIFY_PROFILE;
  if (stage !== 'verify' || file === undefined) return [];
  if (!path.isAbsolute(file)) throw new Error('Invalid Claude verification profile');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw new Error('Invalid Claude verification profile');
  const resolved = fs.realpathSync(file);
  const relative = path.relative(fs.realpathSync(repoRoot), resolved);
  if (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`)) throw new Error('Invalid Claude verification profile');
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  let profile;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino ||
        opened.size > 16384) throw new Error('Invalid Claude verification profile');
    const buffer = Buffer.alloc(16385);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (length > 16384) throw new Error('Invalid Claude verification profile');
    profile = JSON.parse(buffer.toString('utf8', 0, length));
  } finally { fs.closeSync(fd); }
  if (!profile || Object.keys(profile).length !== 1 || !Array.isArray(profile.commands) || profile.commands.length > 32 ||
      profile.commands.some((c) => typeof c !== 'string' || c.length < 1 || c.length > 256 ||
        !/^[A-Za-z0-9_./:=-]+(?: +[A-Za-z0-9_./:=-]+)*$/.test(c))) throw new Error('Invalid Claude verification profile');
  return profile.commands;
}
function permissionSettings(env, commands = []) {
  const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const toolsPath = path.join(claudeHome, 'gsd-core', 'bin', 'gsd-tools.cjs');
  const allow = [
    'Bash(gsd_run *)',
    ...['add', 'commit', 'diff', 'log', 'rev-parse', 'show', 'status'].map(
      (subcommand) => `Bash(git ${subcommand} *)`,
    ),
  ];

  // Permission rules use glob syntax. Grant a literal installed path when it
  // can be expressed without shell metacharacters or permission wildcards.
  if (path.isAbsolute(toolsPath) && !/[^A-Za-z0-9_./ -]/.test(toolsPath)) {
    const argument = toolsPath.includes(' ') ? `"${toolsPath}"` : toolsPath;
    allow.push(`Bash(node ${argument} *)`);
  }

  allow.push(...commands.map((command) => `Bash(${command})`));
  return JSON.stringify({ permissions: { allow } });
}

function sanitizedSpawnError(error) {
  const code = error?.code;
  return { code: typeof code === 'string' && /^E[A-Z0-9_]{1,30}$/.test(code) ? code : 'SPAWN_FAILED' };
}

function recordRateLimit(evidence, info) {
  if (info?.status === 'rejected') evidence.quotaHint = true;

  const nestedReset = info?.unifiedWindows?.seven_day?.resetsAt;
  const eventReset = info?.rateLimitType === 'seven_day' ? info.resetsAt : undefined;
  if (Number.isFinite(nestedReset)) evidence.weeklyResetAt = nestedReset;
  else if (Number.isFinite(eventReset)) evidence.weeklyResetAt = eventReset;
}

function matchesPlainQuotaDiagnostic(line) {
  if (/^\s*[\[{"]/.test(line) || unrelatedFailure.test(line) || negatedQuota.test(line)) return false;
  return quotaSentinel.test(line) || quotaStatus.test(line);
}

function hasFallbackQuotaEvidence(evidence, stdoutHasQuota, authFailed) {
  const { exitCode, result, stderr, spawnError } = evidence;
  if (spawnError || authFailed || Number.isInteger(result?.api_error_status)) return false;

  const subtype = result?.subtype;
  const failedResult = result?.is_error === true || (typeof subtype === 'string' && subtype.startsWith('error_'));
  if (!failedResult && !(exitCode > 0)) return false;

  if (stdoutHasQuota || stderr.split(/\r?\n/).some(matchesPlainQuotaDiagnostic)) return true;
  if (!failedResult) return false;

  const errors = Array.isArray(result.errors) ? result.errors : [];
  return [result.result, result.error, ...errors].some(
    (value) => typeof value === 'string' && value.split(/\r?\n/).some(matchesPlainQuotaDiagnostic),
  );
}

async function runClaudeStep({ repoRoot, command, args = '', instructions = '', stage }, {
  spawnImpl = spawn,
  platform = process.platform,
  reapProcessGroupImpl = reapProcessGroup,
  lifecycleDependencies,
  sourceEnv = process.env,
  timeoutMs,
  signal: abortSignal,
  checkInterruption = () => abortSignal?.aborted,
  resultDrainMs = 15_000,
  persistSession = true,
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

  const env = claudeSubscriptionEnvironment(sourceEnv);
  if (checkInterruption()) return { cancelled: true, lifecycle: { reaped: true, error: null } };
  let commands;
  try {
    commands = verificationCommands(sourceEnv, stage, repoRoot);
  } catch {
    return { spawnError: { code: 'CLAUDE_VERIFY_PROFILE_INVALID' }, lifecycle: { reaped: true, error: null } };
  }
  const prompt = `/gsd-${command}${args ? ` ${args}` : ''}`;
  const claudeArgs = [
    '-p',
    '--permission-mode', 'acceptEdits',
    '--permission-prompts', 'none',
    '--output-format', 'stream-json',
    '--verbose',
    // Load zero MCP servers for every relay stage (--strict-mcp-config with no --mcp-config).
    // Deliberate trade-off: the teardown hang that blocked the relay for ~an hour was a planner
    // session auto-starting a browser-automation MCP that never exited, and reliability must win
    // for a hands-free driver — above all on the plan stage, where the hang happened. The relay
    // already plans with --skip-research (no researcher/doc-fetch MCP), and its Claude planning is
    // only a failover fallback behind interactive planning, so losing planner doc-fetch MCP (e.g.
    // context7) is an acceptable cost. It also lets a finished stage exit cleanly -> ADVANCED
    // rather than being reaped with a signal -> CRASHED. Pairs with the result-drain backstop below.
    '--strict-mcp-config',
    '--settings', permissionSettings(env, commands),
    '--append-system-prompt', instructions
      ? `${unattendedInstructions} Stage boundary: ${instructions}`
      : unattendedInstructions,
    ...(persistSession ? [] : ['--no-session-persistence']),
    '--', prompt,
  ];

  const evidence = {
    exitCode: null,
    signal: null,
    spawnError: null,
    result: null,
    stderr: '',
    limit: null,
    weeklyResetAt: null,
    lifecycle: { reaped: true, error: null },
  };
  let child;
  try {
    if (abortSignal && commands.length) await yieldToSignals();
    if (checkInterruption()) return { cancelled: true, lifecycle: { reaped: true, error: null } };
    child = spawnImpl('claude', claudeArgs, {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...runtimeSpawnOptions(platform),
    });
  } catch (error) {
    evidence.spawnError = sanitizedSpawnError(error);
    return evidence;
  }

  return new Promise((resolve) => {
    let finished = false;
    let reaping;
    let drainDeadline;
    let resultDeadline;
    let resultForceDeadline;
    let stdoutHasQuota = false;
    let rejectedWindow = false;
    let seenRateEvent = false;
    let conflictingWindow = false;
    let resultCount = 0;
    let malformedEvent = false;
    const hasPid = Number.isSafeInteger(child.pid) && child.pid > 0;
    const reap = () => {
      if (!reaping && hasPid) {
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
      clearTimeout(resultDeadline);
      clearTimeout(resultForceDeadline);
      evidence.exitCode = evidence.spawnError ? null : code;
      evidence.signal = signal;
      if (interrupted) {
        if (!evidence.cancelled) evidence.timedOut = true;
      }
      if (hasFallbackQuotaEvidence(evidence, stdoutHasQuota, evidence.authFailed) || evidence.result?.api_error_status === 429) {
        evidence.quotaHint = true;
      }
      evidence.lifecycle = await reap() ?? evidence.lifecycle;
      if (malformedEvent || (code === 0 && !signal && !interrupted &&
          (resultCount !== 1 || (evidence.result.subtype !== 'success' && evidence.result.is_error !== true)))) {
        evidence.protocolError = true;
      }
      if (rejectedWindow && !conflictingWindow && resultCount === 1 && evidence.result?.is_error === true &&
          evidence.result.api_error_status === 429 && code > 0 && !signal && !interrupted &&
          !malformedEvent && !unrelatedFailure.test(evidence.stderr) &&
          !evidence.spawnError && !evidence.authFailed && !evidence.permissionDenials && evidence.lifecycle?.reaped === true) {
        evidence.limit = { source: 'rate_limit_event' };
      }
      if (interrupted) {
        // A failed tree cleanup can leave inherited pipe handles open.
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
      }
      resolve(evidence);
    };
    const deadline = timeoutMs === undefined ? undefined : setTimeout(() => {
      void finish(null, null, true);
    }, timeoutMs);
    const abort = () => { evidence.cancelled = true; void finish(null, null, true); };
    abortSignal?.addEventListener('abort', abort, { once: true });
    if (abortSignal?.aborted) abort();
    child.once('error', (error) => {
      if (!finished) evidence.spawnError = sanitizedSpawnError(error);
    });
    child.once('exit', (code, signal) => {
      if (finished) return;
      // Descendants holding stdout or stderr open can prevent the close event.
      if (platform !== 'win32') void reap();
      drainDeadline = setTimeout(() => {
        flushOutput?.();
        void finish(code, signal, true);
      }, drainTimeoutMs);
    });
    child.once('close', (code, signal) => { void finish(code, signal); });

    const flushOutput = child.stdout && readBoundedLines(child.stdout, (line) => {
      if (finished) return;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        malformedEvent ||= /^\s*[\[{]/.test(line);
        stdoutHasQuota ||= matchesPlainQuotaDiagnostic(line);
        return;
      }
      if (record?.type === 'result') {
        resultCount++;
        evidence.result = record;
        if (Array.isArray(record.permission_denials) && record.permission_denials.length) evidence.permissionDenials = Math.min(record.permission_denials.length, 1000);
        // The agent has finished. If the child nonetheless never closes its pipes or exits (a
        // lingering descendant such as an MCP server can hold the event loop open), reap the
        // process group after a grace window so finish() runs instead of the relay hanging forever.
        // resultDrainMs counts from this final result line; normal teardown (session write, flush,
        // exit) is sub-second whereas the hang this guards is minutes of silence, so the 15s default
        // separates them comfortably. A non-positive or non-finite value disables the backstop by
        // design. Reaping drives exit/close -> finish(); if the group-kill itself fails (e.g. EPERM)
        // or the child is unkillable, nothing else would resolve us, so force a finish after a
        // bounded grace as a last resort so the relay can never hang on a completed-but-wedged child.
        if (Number.isFinite(resultDrainMs) && resultDrainMs > 0 && resultDeadline === undefined) {
          resultDeadline = setTimeout(() => {
            if (finished) return;
            void reap();
            resultForceDeadline = setTimeout(() => {
              if (!finished) void finish(null, null, true);
            }, drainTimeoutMs);
          }, resultDrainMs);
        }
      }
      if (record?.type === 'assistant' && authenticationErrors.has(record.error)) evidence.authFailed = true;
      if (record?.type === 'assistant' && record.error === 'rate_limit') evidence.quotaHint = true;
      if (record?.type === 'rate_limit_event') {
        conflictingWindow ||= seenRateEvent || resultCount > 0;
        seenRateEvent = true;
        const info = record.rate_limit_info;
        rejectedWindow = info?.status === 'rejected' && info.isUsingOverage === false &&
          ['five_hour', 'seven_day'].includes(info.rateLimitType) && Number.isFinite(info.resetsAt);
        recordRateLimit(evidence, info);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (!finished) evidence.stderr = diagnosticTail(evidence.stderr + chunk);
    });
  });
}

module.exports = { claudeSubscriptionEnvironment, runClaudeStep };
