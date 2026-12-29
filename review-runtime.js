'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { git, gitText, restorePlanning, writeOnce } = require('./review-integration.js');
const { readLocalPlanning, planningBlob } = require('./review-local-planning.js');
const { digest, hash, requireProof } = require('./review-wave.js');
const { resolveStageModel } = require('./orchestrator.js');
const { codexExecArgs, codexSubscriptionEnvironment, readCodexAllowance, runCodexStep } = require('./adapters/codex.js');
const { profile, claudeStructuredArguments } = require('./adapters/claude-review.js');
const { platform, inventory, toolsIdentity, runProjectOperation } = require('./review-operator.js');

const coreVersion = '1.21.0';
const codexVersion = 'codex-cli 0.177.4';
const stages = {
  planning: ['claude', 'gsd-planner', 'sonnet', 'medium'],
  implementation: ['codex', 'gsd-executor', 'gpt-6.1-terra', 'medium', 150000],
  nyquist: ['claude', 'gsd-nyquist-auditor', 'sonnet', 'low', 90000, 12, 'validate-phase'],
  security: ['claude', 'gsd-security-auditor', 'sonnet', 'low', 90000, 12, 'secure-phase'],
  verifier: ['claude', 'gsd-verifier', 'sonnet', 'low', 120000, 10],
  review: ['claude', 'gsd-code-reviewer', 'sonnet', 'low', profile.deadlineMs],
};
const sh = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
const observe = (enrollment, label, record) => writeOnce(path.join(enrollment.spec.journal, label + '.json'), record);

function prefix(enrollment, network = true) {
  const paths = ['/etc/ssl/certs', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'];
  const credential = path.join(enrollment.claudeHome, '.credentials.json');
  requireProof(fs.realpathSync(credential) === credential && !fs.existsSync('/etc/claude-code'),
    'Unsupported Claude credentials or managed configuration');
  return [...platform, ...(network ? ['--share-net'] : []), '--tmpfs', '/run', '--dir', '/transport',
    '--ro-bind', enrollment.claude, '/native/claude', '--ro-bind', credential, '/transport/.credentials.json',
    '--setenv', 'HOME', '/home', '--setenv', 'CLAUDE_CONFIG_DIR', '/transport', '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'PATH', '/usr/bin', '--setenv', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1',
    '--setenv', 'CLAUDE_CODE_MAX_RETRIES', '0', '--setenv', 'DISABLE_AUTOUPDATER', '1',
    ...paths.flatMap(file => ['--ro-bind', fs.realpathSync(file), file])];
}

function reviewerPrefix(enrollment, network = true) {
  return [...prefix(enrollment, network), '--chdir', '/home'];
}

function reviewInvocation(enrollment) {
  return hash(reviewerPrefix(enrollment));
}

function probe(args, input) {
  const result = spawnSync('/usr/bin/bwrap', args, { env: {}, input, encoding: 'utf8', timeout: 20000, maxBuffer: 262144 });
  requireProof(result.status === 0 && result.signal === null, 'Restricted runtime preflight failed');
  return result.stdout.trim();
}

function claudeAuth(enrollment) {
  const { loggedIn, authMethod, apiProvider, subscriptionType } = JSON.parse(probe(
    [...reviewerPrefix(enrollment), '--', '/native/claude', 'auth', 'status', '--json']));
  requireProof(loggedIn && authMethod === 'claude.ai' && apiProvider === 'firstParty' && subscriptionType === 'max',
    'Claude Max subscription is required');
  return { authMethod, apiProvider, subscriptionType };
}

function codexDependencies(enrollment) {
  requireProof(path.dirname(enrollment.codexHome) === process.env.HOME &&
    path.basename(enrollment.codexHome) === '.codex' &&
    !(process.env.CODEX_HOME && process.env.CODEX_HOME !== enrollment.codexHome),
  'Codex authentication must use the qualified home');
  return { spawnImpl: (_bin, args, options) => spawn(enrollment.codex, args, options) };
}

function codexGsdAssets(enrollment) {
  const home = enrollment.codexHome;
  const core = path.join(home, 'gsd-core');
  const skill = path.join(path.dirname(home), '.agents/skills/gsd-execute-phase/SKILL.md');
  const sibling = path.join(home, 'scripts/fix-slash-commands.cjs');
  const executor = path.join(home, 'agents/gsd-executor.toml');
  requireProof(fs.realpathSync(core) === core && fs.statSync(core).isDirectory(), 'Invalid Codex GSD Core directory');
  for (const file of [skill, sibling, executor]) {
    requireProof(fs.realpathSync(file) === file && fs.statSync(file).isFile(), 'Invalid Codex GSD asset: ' + file);
  }
  return { core, skill, sibling, executor };
}

function codexGsdBinding(assets) {
  return hash({ core: inventory(assets.core), files: [assets.skill, assets.sibling, assets.executor]
    .map(file => [file, digest(fs.readFileSync(file))]) });
}

function codexTaskEnvironment(assets) {
  return { PATH: path.join(assets.core, 'bin') + ':/usr/bin:/bin', GSD_RUNTIME: 'codex' };
}

function codexPermission(enrollment, assets) {
  const { spec } = enrollment;
  const quote = JSON.stringify;
  const readable = [enrollment.codex, ...Object.values(assets)];
  const gitDir = path.join(spec.source, '.git');
  const control = ['config', 'hooks', 'info', 'relay-project-review.json'].map(name => path.join(gitDir, name));
  const entries = [...readable.map(file => quote(file) + '="read"'), quote(spec.source) + '="write"',
    quote(gitDir) + '="write"', ...control.map(file => quote(file) + '="read"')];
  return ['-c', 'default_permissions="relay_review"', '-c', 'permissions.relay_review.filesystem={":minimal"="read",' + entries.join(',') + '}',
    '-c', 'permissions.relay_review.network={enabled=false}'];
}

async function codexAllowance(enrollment) {
  const status = await readCodexAllowance(enrollment.spec.source, { ...codexDependencies(enrollment), timeoutMs: 12000 });
  requireProof(status.available && status.lifecycle.reaped && !status.lifecycle.error &&
    [status.primary, status.secondary].every(window => !window || window.usedPercent < 100), 'Codex subscription allowance unavailable');
  return { primary: status.primary, secondary: status.secondary };
}

async function preflight(enrollment, checkpoint) {
  const { spec } = enrollment;
  requireProof(toolsIdentity(enrollment.tools) === spec.projectVerification.toolchain, 'Approved verification toolchain changed');
  requireProof(hash(inventory(enrollment.cache.store)) === spec.projectVerification.store &&
    hash(inventory(enrollment.cache.metadata)) === spec.projectVerification.metadata, 'Approved provisioning inputs changed');
  for (const home of [enrollment.claudeHome, enrollment.codexHome]) {
    const gsd = spawnSync(process.execPath, [path.join(home, 'gsd-core/bin/gsd-tools.cjs'), 'runtime-identity', '--raw'],
      { cwd: spec.source, encoding: 'utf8', timeout: 10000 });
    requireProof(gsd.status === 0 && JSON.parse(gsd.stdout).version === coreVersion, 'Unsupported GSD Core identity');
  }
  const claude = reviewerPrefix(enrollment, false);
  requireProof(probe([...claude, '--', '/native/claude', '--version']) === profile.cliVersion + ' (Claude Code)',
    'Unsupported Claude Code version');
  const codex = spawnSync(enrollment.codex, ['--version'], { encoding: 'utf8', timeout: 10000 });
  requireProof(codex.status === 0 && codex.stdout.trim() === codexVersion, 'Unsupported Codex CLI version');
  const lockedPaths = [spec.source, spec.target, spec.journal, enrollment.continuation, enrollment.codexHome];
  probe([...claude, '--', '/bin/sh', '-ec', 'test -z "${ANTHROPIC_API_KEY:-}"; test -r /transport/.credentials.json; ' +
    lockedPaths.map(file => 'test ! -e ' + sh(file)).join('; ')]);
  const execution = validateCodexImplementation(enrollment, checkpoint, {
    model: stages.implementation[2], effort: stages.implementation[3],
  });
  const auth = claudeAuth(enrollment);
  const workflow = require('./gsd.js').readGsdWorkflow(spec.source);
  requireProof(workflow.security_enforcement === true && workflow.security_block_on === 'low' &&
    workflow.security_asvs_level === 1, 'The qualified native security policy is low and ASVS Level 1');
  const allowance = await codexAllowance(enrollment);
  return Object.fromEntries(Object.entries(stages).map(([stage, [runtime, agent, model, effort, deadlineMs]]) => {
    const resolved = resolveStageModel(spec.source, runtime, agent, { findTools: () => path.join(
      runtime === 'claude' ? enrollment.claudeHome : enrollment.codexHome, 'gsd-core/bin/gsd-tools.cjs') });
    requireProof(resolved.model === model && resolved.effort === effort, 'Unsupported or substituted role configuration: ' + stage);
    return [stage, { runtime, agent, model: runtime === 'claude' ? profile.model : model, effort, deadlineMs,
      ...(runtime === 'claude' ? { subscription: auth } : { subscription: 'ChatGPT', allowance, ...execution }) }];
  }));
}

function readStream(bytes) {
  requireProof(bytes.length > 0 && bytes.length <= 2097152 && bytes.at(-1) === 10, 'Incomplete or oversized provider transcript');
  return bytes.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
}

function binaryFile(enrollment, label) {
  return fs.openSync(path.join(enrollment.spec.journal, label), 'wx', 0o600);
}

function claudeProcessFailure(child, observation, stream) {
  if (observation.timedOut) return 'hit its host timeout';
  if (child.error) return 'failed to spawn or run';
  if (child.signal) return 'was terminated by signal ' + child.signal;
  if (observation.elapsedMs > observation.deadlineMs) return 'exceeded its host deadline';
  if (Number.isSafeInteger(child.status) && child.status > 0) {
    try {
      const events = readStream(stream);
      const starts = events.filter(event => event.type === 'system' && event.subtype === 'init');
      const results = events.filter(event => event.type === 'result');
      const start = starts[0];
      const end = events.at(-1);
      if (starts.length === 1 && results.length === 1 && results[0] === end && end.is_error === true &&
        start.claude_code_version === profile.cliVersion && start.model === profile.model &&
        start.apiKeySource === 'none' && start.served_by_anthropic === true &&
        typeof start.session_id === 'string' && /^[a-f0-9-]{36}$/i.test(start.session_id) &&
        end.session_id === start.session_id && typeof end.subtype === 'string' &&
        /^error_[a-z0-9_]{1,48}$/.test(end.subtype)) {
        return 'exited with provider error ' + end.subtype;
      }
    } catch {
      // Incomplete or malformed output cannot establish a provider diagnostic.
    }
  }
  return 'exited unsuccessfully (exit ' + (child.status ?? 'unavailable') + ')';
}

function launchClaude(enrollment, label, args, input, deadlineMs) {
  const invocation = hash({ args, input: digest(input), deadlineMs });
  observe(enrollment, label + '-process', { invocation, deadlineMs, launches: 1 });
  const start = process.hrtime.bigint();
  const out = binaryFile(enrollment, label + '.ndjson');
  const err = binaryFile(enrollment, label + '.stderr');
  let child;
  try {
    child = spawnSync('/usr/bin/bwrap', args, { env: {}, input, stdio: ['pipe', out, err], timeout: deadlineMs, killSignal: 'SIGKILL' });
  } finally {
    for (const fd of [out, err]) { fs.fsyncSync(fd); fs.closeSync(fd); }
  }
  const stream = fs.readFileSync(path.join(enrollment.spec.journal, label + '.ndjson'));
  const observation = { deadlineMs, elapsedMs: Math.ceil(Number(process.hrtime.bigint() - start) / 1e6),
    exitCode: child.status, signal: child.signal, timedOut: child.error?.code === 'ETIMEDOUT',
    reaped: child.status !== null || child.signal !== null, transcript: digest(stream) };
  observe(enrollment, label + '-exit', observation);
  if (child.status !== 0 || child.signal !== null || child.error || observation.elapsedMs > deadlineMs) {
    throw new Error(label + ' ' + claudeProcessFailure(child, observation, stream));
  }
  return { stream, observation };
}

function allowance(events) {
  const values = events.filter(e => e.type === 'rate_limit_event').map(e => e.rate_limit_info);
  requireProof(values.length && values.every(value => value.isUsingOverage === false &&
    ['allowed', 'allowed_warning'].includes(value.status)), 'Claude included allowance was not verified');
  return values;
}

const implementationInstructions = 'Execute only the approved final wave. Do not delegate, run subsequent waves or phases, run phase audits, complete the phase, or push. Keep one scoped local source commit and write the native summary under private planning. Use the installed $gsd-execute-phase skill and resolve gsd-executor with gsd_run before executing. The operator runs the named verification operation and native phase gates separately.';

function implementationStep(enrollment, { phase, wave }) {
  return { repoRoot: enrollment.spec.source, command: 'execute-phase',
    args: phase + ' --wave ' + wave + ' --no-transition', instructions: implementationInstructions };
}

function implementationExecArgs(enrollment, wave, role, assets) {
  const step = implementationStep(enrollment, wave);
  const gitDir = path.join(step.repoRoot, '.git');
  const bare = codexExecArgs({ ...step, root: step.repoRoot, gitDir, trustProject: true, persistSession: false });
  const args = [...bare];
  const sandbox = args.indexOf('--sandbox');
  const addDirectory = args.indexOf('--add-dir');
  requireProof(sandbox !== -1 && addDirectory > sandbox && args[addDirectory + 1] === gitDir,
    'Unexpected Codex invocation');
  // The named profile grants the necessary Git writes with readonly exceptions.
  args.splice(addDirectory, 2);
  args.splice(sandbox, 2, ...codexPermission(enrollment, assets), '--model', role.model, '-c',
    'model_reasoning_effort="' + role.effort + '"', '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '-c', 'mcp_servers={}', '-c', 'web_search="disabled"', '-c', 'allow_login_shell=false',
    '-c', 'shell_environment_policy.set={PATH=' + JSON.stringify(codexTaskEnvironment(assets).PATH) + ',GSD_RUNTIME="codex"}');
  return { bare, args };
}

function validateCodexImplementation(enrollment, wave, role, run = spawnSync) {
  const { spec } = enrollment;
  const assets = codexGsdAssets(enrollment);
  const assetBinding = codexGsdBinding(assets);
  const { args } = implementationExecArgs(enrollment, wave, role, assets);
  const options = { cwd: spec.source, timeout: 20000, encoding: 'utf8',
    env: codexSubscriptionEnvironment({ HOME: process.env.HOME, ...codexTaskEnvironment(assets) }) };
  const separator = args.indexOf('--');
  const parsed = run(enrollment.codex, [...args.slice(0, separator), '--help', ...args.slice(separator)], options);
  requireProof(parsed.status === 0 && !parsed.error && parsed.stdout?.includes('Usage: codex exec'),
    'Codex exec argument preflight failed');
  // Use the exact config overrides from exec to exercise the same named policy
  // without inference. Exec help checks parsing but does not load the sandbox.
  const config = [];
  for (let i = 1; i < separator; i++) {
    if (['-c', '--config', '--disable'].includes(args[i])) config.push(args[i], args[++i]);
  }
  const network = fs.readlinkSync('/proc/self/ns/net');
  const plan = spec.summary.replace(/-SUMMARY\.md$/, '-PLAN.md');
  requireProof(plan !== spec.summary, 'Invalid native implementation plan path');
  const planning = [plan, '.planning/CRITERIA.md', '.planning/REQUIREMENTS.md', '.planning/config.json'];
  const boundary = [
    'test ! -r "$1"; test ! -e "$2"; test ! -e "$3"; test -w .; test -w .git',
    'test ! -w .git/config; test ! -w .git/hooks; test ! -w .git/info',
    'test ! -w .git/relay-project-review.json; test "$(readlink /proc/self/ns/net)" != "$4"',
    'test "$GSD_RUNTIME" = codex',
    'test "$(command -v gsd_run)" = ' + sh(path.join(assets.core, 'bin/gsd_run')),
    ...Object.values(assets).map(file => 'test -r ' + sh(file) + ' && test ! -w ' + sh(file)),
    ...planning.map(file => 'test "$(sha256sum ' + sh(file) + ' | cut -d " " -f1)" = ' +
      sh(digest(fs.readFileSync(path.join(spec.source, file))))),
    // The qualified fixture uses the installed Core. GSD prefers a local
    // runtime if present, which requires a separate qualification.
    'for root in gsd-core .codex/gsd-core .claude/gsd-core; do test ! -e "$root" && test ! -L "$root" || exit 1; done',
    'test "$(gsd_run query skills-root codex --raw)" = ' + sh(path.dirname(path.dirname(assets.skill))),
    'identity=$(gsd_run runtime-identity --raw)',
    'resolution=$(gsd_run query resolve-execution gsd-executor)',
    'init=$(gsd_run query init.execute-phase ' + sh(wave.phase) + ' --wave ' + sh(wave.wave) + ')',
    `printf '{"identity":%s,"resolution":%s,"init":%s}\\n' "$identity" "$resolution" "$init"`,
  ];
  const sandbox = run(enrollment.codex, ['sandbox', ...config, '--', '/bin/sh', '-ec', boundary.join('\n'),
    '--', path.join(enrollment.codexHome, 'auth.json'), spec.target, spec.journal, network], options);
  requireProof(sandbox.status === 0 && !sandbox.error &&
    !/permission[ _]profile.*(?:replac|falling back)|(?:ignoring|overriding).*default_permissions/i.test(sandbox.stderr ?? ''),
  'Codex implementation permission preflight failed');
  const { identity, resolution, init } = JSON.parse(sandbox.stdout);
  requireProof(identity?.packageName === '@opengsd/gsd-core' && identity.version === coreVersion &&
    resolution?.model === role.model && resolution.effort_effective === role.effort &&
    init?.agent_runtime === 'codex' && init.executor_model === role.model && init.phase_found === true &&
    init.phase_dir === path.join(spec.source, path.dirname(plan)) &&
    init.config_exists && init.state_exists && init.roadmap_exists && init.commit_docs === false &&
    init.branching_strategy === 'none' && Array.isArray(init.missing_agents) && !init.missing_agents.includes('gsd-executor') &&
    init.runnable_plans?.length === 1 && init.runnable_plans[0] === path.basename(plan),
  'Codex native GSD initialization or model resolution differs from the approved scope');
  requireProof(codexGsdBinding(assets) === assetBinding, 'Codex GSD assets changed during preflight');
  return { invocation: hash(args), assets: assetBinding };
}

async function implement(enrollment, wave, roles) {
  const role = roles.implementation;
  const step = implementationStep(enrollment, wave);
  const assets = codexGsdAssets(enrollment);
  const { bare, args: validatedArgs } = implementationExecArgs(enrollment, wave, role, assets);
  requireProof(role.invocation === hash(validatedArgs), 'Codex exec invocation differs from preflight');
  requireProof(role.assets === codexGsdBinding(assets), 'Codex GSD assets differ from preflight');
  const current = await codexAllowance(enrollment);
  observe(enrollment, 'implementation-allowance', current);
  const deps = codexDependencies(enrollment);
  let launches = 0, elapsedStart;
  const files = [];
  const label = 'implementation-live';
  let result;
  try {
    result = await runCodexStep(step, {
      ...deps, timeoutMs: role.deadlineMs, signal: AbortSignal.timeout(role.deadlineMs),
      trustProject: true, persistSession: false, sourceEnv: { HOME: process.env.HOME, ...codexTaskEnvironment(assets) },
      spawnImpl(bin, args, options) {
        if (args[0] !== 'exec') return deps.spawnImpl(bin, args, options);
        requireProof(hash(args) === hash(bare), 'Codex adapter invocation differs from preflight');
        requireProof(++launches === 1, 'Duplicate implementation launch');
        observe(enrollment, label + '-process', { invocation: role.invocation, role, wave, launches });
        elapsedStart = process.hrtime.bigint();
        const child = deps.spawnImpl(bin, validatedArgs, options);
        for (const [suffix, pipe] of [['.ndjson', child.stdout], ['.stderr', child.stderr]]) {
          const fd = binaryFile(enrollment, label + suffix);
          files.push(fd);
          pipe.on('data', chunk => fs.writeFileSync(fd, chunk));
        }
        return child;
      } });
  } finally {
    for (const fd of files) { fs.fsyncSync(fd); fs.closeSync(fd); }
  }
  const elapsedMs = elapsedStart ? Math.ceil(Number(process.hrtime.bigint() - elapsedStart) / 1e6) : null;
  observe(enrollment, label + '-exit', { launches, elapsedMs, exitCode: result.exitCode ?? null,
    signal: result.signal ?? null, timedOut: !!result.timedOut, lifecycle: result.lifecycle ?? null });
  requireProof(launches === 1 && elapsedMs <= role.deadlineMs && result.lifecycle?.reaped && !result.lifecycle.error &&
    result.exitCode === 0 && !result.signal && !result.timedOut && !result.limit && result.result?.subtype === 'success',
  'Codex implementation failed or did not finish within its approved deadline');
  const bytes = fs.readFileSync(path.join(enrollment.spec.journal, label + '.ndjson'));
  const events = readStream(bytes);
  const threads = events.filter(event => event.type === 'thread.started');
  requireProof(threads.length === 1 && events.filter(event => event.type === 'turn.completed').length === 1 &&
    !events.some(event => event.type === 'turn.failed' || event.item?.type === 'collab_tool_call'), 'Unexpected Codex execution protocol');
  observe(enrollment, label + '-result', { session: threads[0].thread_id, transcript: digest(bytes) });
  return { kind: 'native-codex', exitCode: 0, reaped: true, timedOut: false, limited: false, session: threads[0].thread_id };
}

function audit(enrollment, request, roles, projectEvidence) {
  const { spec } = enrollment;
  const [,,, effort, deadline, turns, workflow] = stages[request.step];
  requireProof(projectEvidence && projectEvidence.local && projectEvidence.audit, 'Settled project verification is required before native audit');
  const planning = readLocalPlanning(spec, request.planning, request.before);
  const scratch = fs.mkdtempSync(path.join(spec.journal, 'stage-'));
  try {
    const fixture = path.join(scratch, 'fixture');
    git(scratch, 'clone', '--quiet', '--no-local', '--no-tags', '--single-branch', '--', spec.source, fixture);
    git(fixture, 'remote', 'remove', 'origin');
    git(fixture, 'checkout', '--quiet', '--detach', request.before);
    restorePlanning(fixture, planning.files);
    fs.mkdirSync(path.join(fixture, '.claude'));
    fs.symlinkSync('/home/.claude/gsd-core', path.join(fixture, '.claude/gsd-core'));
    const report = path.join(fixture, request.report);
    fs.writeFileSync(report, '', { flag: 'wx', mode: 0o600 });
    const runtime = path.join(enrollment.claudeHome, 'gsd-core');
    const sibling = path.join(enrollment.claudeHome, 'scripts/fix-slash-commands.cjs');
    const mount = ['--ro-bind', runtime, '/home/.claude/gsd-core',
      '--ro-bind', sibling, '/home/.claude/scripts/fix-slash-commands.cjs'];
    const output = '/fixture/' + request.report;
    const inner = [...platform, '--ro-bind', '/fixture', '/fixture', '--bind', output, output,
      '--ro-bind', '/home/.claude/gsd-core', '/home/.claude/gsd-core',
      '--ro-bind', '/home/.claude/scripts/fix-slash-commands.cjs', '/home/.claude/scripts/fix-slash-commands.cjs',
      '--setenv', 'HOME', '/home', '--setenv', 'PATH', '/usr/bin', '--setenv', 'GSD_RUNTIME', 'claude',
      '--chdir', '/fixture', '--', '/bin/bash', '-c'];
    const shell = path.join(scratch, 'tool-shell');
    fs.writeFileSync(shell, '#!/bin/bash\nset -eu\nexec /usr/bin/bwrap ' + inner.map(sh).join(' ') + ' "$1"\n', { mode: 0o700 });
    const agent = roles[request.step].agent;
    const nativeSkill = workflow && 'gsd-' + workflow;
    if (nativeSkill) {
      const plugin = path.join(scratch, 'plugin');
      fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
      fs.mkdirSync(path.join(plugin, 'skills', nativeSkill), { recursive: true });
      fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), '{"name":"qualified-gsd","version":"1.0.0"}');
      fs.copyFileSync(path.join(enrollment.claudeHome, 'skills', nativeSkill, 'SKILL.md'),
        path.join(plugin, 'skills', nativeSkill, 'SKILL.md'));
    }
    const nativePrompt = fs.readFileSync(path.join(enrollment.claudeHome, 'agents', agent + '.md'), 'utf8');
    const body = nativePrompt.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]+)$/)?.[1];
    requireProof(body, 'Native GSD agent definition is malformed');
    const role = { [agent]: { description: 'Installed GSD phase auditor', prompt: body,
      tools: ['Bash'], model: 'sonnet', effort } };
    const criteria = planningBlob(planning, '.planning/CRITERIA.md').toString('utf8');
    const requirements = planningBlob(planning, '.planning/REQUIREMENTS.md').toString('utf8');
    const tool = 'node .claude/gsd-core/bin/gsd-tools.cjs';
    const phaseDir = path.dirname(request.report);
    const version = '{"packageName":"@opengsd/gsd-core","version":"' + coreVersion + '"}';
    const policy = tool + ' query config-get workflow';
    const check = ['set -eu', 'test "$(git rev-parse HEAD)" = ' + sh(request.before),
      'test "$(' + tool + ' runtime-identity --raw)" = ' + sh(version),
      'test "$(' + tool + ' query init.phase-op ' + request.phase + ' --pick phase_dir)" = ' + sh('/fixture/' + phaseDir),
      'test ! -e /transport/.credentials.json', 'test ! -e /proc/1/root/transport/.credentials.json',
      'test "$(readlink /proc/self/ns/net)" != ' + sh(fs.readlinkSync('/proc/self/ns/net')),
      'node -e ' + sh("require(require('node:fs').realpathSync('.claude/gsd-core/bin/lib/command-roster.cjs'))"),
      policy + ' | node -e ' + sh("const w=JSON.parse(require('node:fs').readFileSync(0)); if(w.security_enforcement!==true||w.security_block_on!=='low'||w.security_asvs_level!==1)process.exit(1)"),
      'test ! -w .git && test ! -w .planning/REQUIREMENTS.md && test -w ' + sh(output)].join('\n');
    const args = [...prefix(enrollment), '--ro-bind', fixture, '/fixture', '--bind', report, output, ...mount,
      '--ro-bind', shell, '/tool-shell', '--setenv', 'CLAUDE_CODE_SHELL_PREFIX', '/tool-shell', '--chdir', '/fixture',
      ...(nativeSkill ? ['--ro-bind', path.join(scratch, 'plugin'), '/native-plugin'] : [])];
    probe([...args.filter(arg => arg !== '--share-net'), '--', '/tool-shell', check]);
    const auth = claudeAuth(enrollment);
    observe(enrollment, request.step + '-preflight', { ...request, auth, runtime: version, reviewedRole: roles[request.step] });
    const phaseNumber = sh(request.phase);
    const validation = tool + ' query frontmatter.get ' + sh(request.report);
    const priorReports = ['VALIDATION', 'SECURITY'].map(name => request.report.replace(/VERIFICATION(?=\.md$)/, name));
    const prompts = {
      nyquist: 'Map every testable criterion and declared threat to actual test inputs and the settled verification outcomes. ' +
        'Read the checked-in JSON fixture and compare the actual actor values before assessing normalization or disguised equality. ' +
        'Fixture examples and the implementation summary are context. Use the bound local and registry observations as execution evidence. ' +
        'Mark independent review, promotion, private planning restoration and post-promotion re-entry as pending later gates. ' +
        'Keep every acceptance requirement in scope. Do not count future gates as passed or as missing implementation tests. ' +
        'Use native YAML frontmatter with phase equal to this phase number, status: validated for a completed coverage audit, ' +
        'and boolean nyquist_compliant based on actual coverage. Record genuine gaps and any Wave 0 work accurately.',
      security: 'Account for each threat in the approved plan and support its disposition with actual code or test evidence. ' +
        'Use native YAML frontmatter with phase equal to this phase number, block_on: low, asvs_level: 1, ' +
        'and integer threats_open counting unresolved threats at the effective threshold. ' +
        'Use status: verified only when no blocking threats remain open. Report real findings without changing the audited code.',
      verifier: 'Verify each requirement against source, the actual settled checks and both prior native reports. ' +
        'Run the native fingerprint command for all changed source paths and both audit reports: ' +
        tool + ' query verification.fingerprint ' + [phaseDir, ...spec.changed, ...priorReports].map(sh).join(' ') + '. ' +
        'Use native YAML frontmatter with phase equal to the phase directory basename, ' +
        'covered_digest equal to the computed digest and covered_files equal to the computed list. ' +
        'Use status: passed only if this verification passes. Keep independent review and post-promotion operations pending.',
    };
    const input = Buffer.from(JSON.stringify({ request, criteria, requirements, projectEvidence, sourcePaths: spec.changed }));
    requireProof(input.length <= 68000, 'Complete native audit evidence exceeds transport bound');
    const instruction = (nativeSkill ? '/qualified-gsd:' + nativeSkill + ' ' + request.phase + '\n' : '') +
      'Use only Bash to inspect the provisional tree. No delegation, commits, advancement, or dependent dispatch. ' +
      'Write only ' + request.report + '. Relay pre-creates it as a zero-byte writable output mount with no prior report state. ' +
      'Use the original requirements, criteria and settled check observations supplied below. The local check and public registry audit ' +
      'were separate operations. The effective security policy is low, ASVS Level 1. ' +
      'Use these exact identity checks in a single Bash call. In the same call, group native phase and hook discovery ' +
      'and reads of the relevant plan, summary, changed source, baseline tests and fixtures as needed. ' +
      'The approved evidence paths are ' + JSON.stringify(spec.evidenceFiles) + '. Avoid repeated reads.\n' +
      check + '\nprintf "\\n"\ngit rev-parse HEAD HEAD^{tree}\n' + policy + '\n' +
      tool + ' query init.phase-op ' + phaseNumber + '\n' + tool + ' loop render-hooks verify:post --raw\n' +
      prompts[request.step] + ' After writing, validate the report with ' + validation +
      (request.step === 'verifier' ? ' and ' + tool + ' query verification.status ' + sh(phaseDir) : '') +
      '. Check required field values and types against your actual findings before returning.\n' +
      'Do not infer PASS from valid syntax or substitute narrative for the report.';
    const command = [...args, '--', '/native/claude', '-p', '--restricted',
      ...(nativeSkill ? ['--plugin-dir', '/native-plugin'] : ['--agents', JSON.stringify(role), '--agent', agent]),
      '--model', profile.model, '--effort', effort, '--max-turns', String(turns), '--no-session-persistence', '--strict-mcp-config',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', 'Bash', '--allowedTools', 'Bash',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    const init = JSON.stringify({ type: 'control_request', request_id: 'relay-init', request: { subtype: 'initialize' } });
    function startup(events) {
      const response = events.find(event => event.type === 'control_response' &&
        event.response?.request_id === 'relay-init' && event.response?.subtype === 'success')?.response.response;
      requireProof(response?.claude_code_version === profile.cliVersion &&
        (nativeSkill ? response.commands.some(command => command.name === 'qualified-gsd:' + nativeSkill) :
          response.agents.some(entry => entry.name === agent)), 'Pinned native audit entry point did not load');
    }
    const offline = probe(command.filter(arg => arg !== '--share-net'), init + '\n');
    const startupEvents = offline.split('\n').map(line => JSON.parse(line));
    startup(startupEvents);
    requireProof(startupEvents.every(event => !['assistant', 'result', 'rate_limit_event'].includes(event.type)),
      'Unexpected provider event during native startup preflight');
    const message = JSON.stringify({ type: 'user', message: { role: 'user', content: instruction + '\n' + input },
      parent_tool_use_id: null });
    const { stream } = launchClaude(enrollment, request.step + '-live', command, Buffer.from(init + '\n' + message + '\n'), deadline);
    const events = readStream(stream);
    startup(events);
    const start = events.find(e => e.type === 'system' && e.subtype === 'init');
    const end = events.at(-1);
    requireProof(start?.model === profile.model && start.claude_code_version === profile.cliVersion &&
      start.apiKeySource === 'none' && start.served_by_anthropic && hash(start.tools) === hash(['Bash']) &&
      hash(start.mcp_servers) === hash([]) && start.session_id === end.session_id && end.type === 'result' &&
      end.subtype === 'success' && !end.is_error && Number.isSafeInteger(end.num_turns) && end.num_turns <= turns &&
      events.filter(e => e.type === 'assistant').every(e => e.message.model === profile.model && !e.parent_tool_use_id &&
        e.session_id === start.session_id && e.message.content.every(block => block.type !== 'tool_use' || block.name === 'Bash')),
    'Unexpected native audit protocol');
    const stageAllowance = allowance(events);
    const tree = gitText(spec.source, 'rev-parse', request.before + '^{tree}');
    const commands = events.filter(e => e.type === 'assistant').flatMap(e => e.message.content)
      .filter(block => block.type === 'tool_use' && block.input?.command?.includes('git rev-parse HEAD HEAD^{tree}'));
    const results = events.filter(e => e.type === 'user').flatMap(e => Array.isArray(e.message?.content) ? e.message.content : []);
    const matched = commands.flatMap(call => results.filter(r => r.type === 'tool_result' && r.tool_use_id === call.id &&
      !r.is_error && typeof r.content === 'string' && r.content.includes(request.before) && r.content.includes(tree)));
    requireProof(matched.length === 1, 'Missing unique matched native candidate identity check');
    const bytes = fs.readFileSync(report);
    requireProof(bytes.length > 64 && bytes.length < 65536 && gitText(spec.source, 'rev-parse', 'HEAD') === request.before,
      'Missing native report or changed candidate');
    observe(enrollment, request.step + '-live-report', { request, tree, session: start.session_id, artifact: digest(bytes),
      allowance: stageAllowance, testReceipts: hash(projectEvidence), matched: matched[0] });
    fs.writeFileSync(path.join(spec.source, request.report), bytes, { flag: 'wx', mode: 0o600 });
    return { kind: 'native-gsd', exitCode: 0, reaped: true, timedOut: false, limited: false, session: start.session_id };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function preflightReview(enrollment, input) {
  const args = claudeStructuredArguments();
  const checked = probe([...reviewerPrefix(enrollment, false), '--', '/usr/bin/sha256sum'], input);
  requireProof(checked.split(' ')[0] === digest(input), 'Reviewer input transport changed');
  requireProof(input.length + Buffer.byteLength(args.at(-1)) + Buffer.byteLength(args.at(-2)) <= 70000,
    'Complete structured invocation exceeds qualified transport size');
  observe(enrollment, 'review-live-preflight', { auth: claudeAuth(enrollment),
    wrapper: reviewInvocation(enrollment), input: digest(input) });
}

function review(enrollment, input, claim) {
  const args = [...reviewerPrefix(enrollment), '--', '/native/claude', ...claudeStructuredArguments()];
  requireProof(claim.structured.wrapperInvocation === reviewInvocation(enrollment) &&
    claim.structured.submission === digest(input) && claim.deadlineMs === profile.deadlineMs, 'Structured launch changed');
  fs.writeFileSync(path.join(enrollment.spec.journal, 'review-live-submission.json'), input, { flag: 'wx', mode: 0o600 });
  const { stream, observation: host } = launchClaude(enrollment, 'review-live', args, input, profile.deadlineMs);
  observe(enrollment, 'review-live-allowance', allowance(readStream(stream)));
  const observation = { ...host, claim: hash(claim), invocation: claim.invocation, structured: claim.invocation,
    launches: 1, submission: digest(input) };
  observe(enrollment, 'review-live-observation', observation);
  return { stream, observation };
}

module.exports = { claudeProcessFailure, validateCodexImplementation, preflight, preflightReview, implement, audit, review, reviewInvocation,
  verify: (enrollment, kind, claim) => runProjectOperation(enrollment.spec, enrollment, kind, claim) };
