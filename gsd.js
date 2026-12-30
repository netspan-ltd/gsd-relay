'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GSD_VERSION } = require('./orchestrator-config.js');

const queryTimeout = 30_000;

function resolveGsdTools(gsdToolsPath) {
  if (gsdToolsPath !== undefined) {
    if (typeof gsdToolsPath !== 'string' || !path.isAbsolute(gsdToolsPath)) {
      throw new TypeError('gsdToolsPath must be an absolute path to gsd-tools.cjs');
    }
    if (!fs.statSync(gsdToolsPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`GSD tools file not found at ${gsdToolsPath}`);
    }
    return gsdToolsPath;
  }

  const configHomes = [
    process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  ];
  const candidates = configHomes.map((home) => path.resolve(home, 'gsd-core/bin/gsd-tools.cjs'));
  const installed = candidates.find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!installed) {
    throw new Error(`Install GSD Core ${GSD_VERSION} or pass an absolute gsdToolsPath. Searched ${candidates.join(', ')}`);
  }
  return installed;
}

function runQuery(repoRoot, toolsPath, query, { raw = true, verb = 'query', observe } = {}) {
  const label = query.join(' ');
  try {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-query-'));
    try {
      const stdout = path.join(scratch, 'stdout');
      const stderr = path.join(scratch, 'stderr');
      const descriptors = [];
      let result;
      const args = [toolsPath, verb, ...query, '--project-dir', repoRoot, ...(raw ? ['--raw'] : [])];
      const invocation = observe ? { executable: process.execPath, args, cwd: repoRoot,
        coreEntry: createHash('sha256').update(fs.readFileSync(toolsPath)).digest('hex'), deadlineMs: queryTimeout,
        scratch, killSignal: 'SIGKILL' } : null;
      try {
        descriptors.push(fs.openSync(stdout, 'w'));
        descriptors.push(fs.openSync(stderr, 'w'));
        result = spawnSync(process.execPath, args, {
          cwd: repoRoot,
          env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
          stdio: ['ignore', ...descriptors],
          timeout: queryTimeout,
          killSignal: 'SIGKILL',
        });
      } finally {
        for (const descriptor of descriptors) fs.closeSync(descriptor);
      }

      if (observe) {
        const capture = (file) => {
          const size = fs.statSync(file).size;
          const fd = fs.openSync(file, 'r');
          try {
            fs.fsyncSync(fd);
            const bytes = Buffer.alloc(Math.min(size, 524288));
            const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
            return { size, base64: bytes.subarray(0, read).toString('base64'), complete: read === size };
          } finally { fs.closeSync(fd); }
        };
        const observation = { invocation, exitCode: result.status, signal: result.signal, error: result.error?.code ?? null,
          stdout: capture(stdout), stderr: capture(stderr) };
        observe(observation);
        if (!observation.stdout.complete || !observation.stderr.complete) throw new Error('Native completion output exceeded its capture bound');
      }
      if (result.error) throw result.error;
      if (result.status !== 0) {
        const diagnostic = fs.readFileSync(stderr, 'utf8').trim();
        throw new Error(diagnostic || `GSD exited with ${result.signal || result.status}`);
      }

      let output = fs.readFileSync(stdout, 'utf8').trim();
      // GSD spills large JSON responses into the subprocess's temp directory.
      if (output.startsWith('@file:')) {
        const spill = output.slice(6);
        if (!path.isAbsolute(spill) || !path.normalize(spill).startsWith(`${scratch}${path.sep}`)) {
          throw new Error(`Invalid GSD spill path: ${spill}`);
        }
        output = fs.readFileSync(spill, 'utf8');
      }
      const payload = JSON.parse(output);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Expected a JSON object');
      }
      if (Object.hasOwn(payload, 'error')) {
        throw new Error(typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error));
      }
      return payload;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  } catch (cause) {
    throw new Error(`GSD query ${label} failed in ${repoRoot}: ${cause.message}`, { cause });
  }
}

function phaseKey(id) {
  return /^\d+(?:\.\d+)*$/.test(id) ? id.replace(/(^|\.)0+(?=\d)/g, '$1') : id;
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function expectResponse(condition, query, detail) {
  if (!condition) throw new Error(`Invalid GSD ${query} response: ${detail}`);
}

function indexPhases(rows, idField, query) {
  expectResponse(Array.isArray(rows), query, 'expected a phases array');
  const indexed = new Map();
  for (const row of rows) {
    const id = row?.[idField];
    expectResponse(isText(id), query, `expected a phase identifier in ${idField}`);
    const key = phaseKey(id);
    expectResponse(!indexed.has(key), query, `ambiguous phase identifier ${id}`);
    indexed.set(key, row);
  }
  return indexed;
}

function readPlans(query, roadmapPhase, inspectedPhase) {
  const id = roadmapPhase.number;
  const source = `roadmap.analyze and planning.inspect for phase ${id}`;
  const hasDirectory = roadmapPhase.disk_status !== 'no_directory';
  const inspectedPlanCount = inspectedPhase ? inspectedPhase.plan_count : 0;
  expectResponse(hasDirectory === Boolean(inspectedPhase), source, 'phase directory evidence differs');
  expectResponse(Number.isSafeInteger(roadmapPhase.plan_count) && roadmapPhase.plan_count >= 0 &&
    roadmapPhase.plan_count === inspectedPlanCount, source, 'plan counts differ or are invalid');
  if (!inspectedPhase) return [];

  expectResponse(Array.isArray(inspectedPhase.plans), source, 'expected an inspected plans array');
  const activeIds = new Set();
  for (const plan of inspectedPhase.plans) {
    expectResponse(isText(plan?.id) && typeof plan.superseded === 'boolean', source, 'invalid inspected plan row');
    if (!plan.superseded) {
      expectResponse(!activeIds.has(plan.id), source, `duplicate plan identifier ${plan.id}`);
      activeIds.add(plan.id);
    }
  }
  expectResponse(activeIds.size === roadmapPhase.plan_count, source, 'inspected active plan IDs do not match the plan count');
  if (activeIds.size === 0) return [];

  const result = query('phase-plan-index', id);
  const indexSource = `phase-plan-index for phase ${id}`;
  expectResponse(isText(result.phase) && phaseKey(result.phase) === phaseKey(id), indexSource, 'returned a different phase identifier');
  expectResponse(Array.isArray(result.plans) && result.plans.length === activeIds.size, indexSource, 'plan count differs from planning.inspect');
  const plans = result.plans.map((plan) => {
    expectResponse(isText(plan?.id) && Number.isSafeInteger(plan.wave) && plan.wave >= 1 &&
      typeof plan.has_summary === 'boolean' && typeof plan.halted === 'boolean' &&
      (!plan.halted || plan.has_summary), indexSource, 'invalid plan row');
    expectResponse(activeIds.delete(plan.id), indexSource, `unexpected or repeated plan identifier ${plan.id}`);
    return { id: plan.id, wave: plan.wave, hasSummary: plan.has_summary, halted: plan.halted };
  });
  return plans.sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}

function activeValue(inspection, field) {
  const value = inspection.active?.[field]?.value;
  expectResponse(value === null || typeof value === 'string', 'planning.inspect', `invalid active ${field} value`);
  return value;
}

function checkRoadmap(roadmapFile) {
  try {
    if (!fs.statSync(roadmapFile).isFile()) throw new Error('expected a regular file');
    fs.accessSync(roadmapFile, fs.constants.R_OK);
  } catch (cause) {
    throw new Error(`Cannot read GSD roadmap ${roadmapFile}: ${cause.message}`, { cause });
  }
}

function readGsdState(repoRoot, { gsdToolsPath } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) {
    throw new TypeError('readGsdState requires an explicit repository root');
  }
  const root = path.resolve(repoRoot);
  const roadmapFile = path.join(root, '.planning', 'ROADMAP.md');
  checkRoadmap(roadmapFile);

  const toolsPath = resolveGsdTools(gsdToolsPath);
  const query = (...args) => runQuery(root, toolsPath, args);
  const roadmap = query('roadmap.analyze');
  const roadmapPhases = indexPhases(roadmap.phases, 'number', 'roadmap.analyze');
  expectResponse(roadmapPhases.size > 0, 'roadmap.analyze', `no phases found in ${roadmapFile}`);

  const inspection = query('planning.inspect');
  expectResponse(inspection.schema_version === 1, 'planning.inspect', 'expected schema version 1');
  const activePhase = activeValue(inspection, 'phase');
  const currentPlan = activeValue(inspection, 'plan');
  const stateStatus = activeValue(inspection, 'status');
  const inspectedPhases = indexPhases(inspection.phases, 'phase_id', 'planning.inspect');
  const phases = Array.from(roadmapPhases, ([key, phase]) => {
    const label = `roadmap.analyze for phase ${phase.number}`;
    expectResponse(isText(phase.name) && isText(phase.disk_status) && typeof phase.has_context === 'boolean' &&
      typeof phase.roadmap_complete === 'boolean', label, 'invalid phase row');
    const inspected = inspectedPhases.get(key);
    if (inspected) {
      const status = inspected.verification?.status;
      expectResponse(typeof inspected.complete === 'boolean' && (status === null || isText(status)),
        `planning.inspect for phase ${phase.number}`, 'invalid phase completion or verification status');
    }
    const verificationStatus = inspected?.verification.status ?? null;
    const plans = readPlans(query, phase, inspected);
    const completedPlanCount = plans.filter((plan) => plan.hasSummary && !plan.halted).length;
    const remainingPlanCount = plans.length - completedPlanCount;
    return {
      id: phase.number,
      name: phase.name,
      hasContext: phase.has_context,
      diskStatus: phase.disk_status,
      verificationStatus,
      roadmapComplete: phase.roadmap_complete,
      complete: plans.length > 0 && inspected?.complete === true && verificationStatus === 'passed' &&
        phase.roadmap_complete && remainingPlanCount === 0,
      plans,
      completedPlanCount,
      remainingPlanCount,
    };
  });
  const currentPhase = roadmapPhases.get(phaseKey(activePhase))?.number ?? activePhase;
  const nextPhase = phases.find((phase) => !phase.complete)?.id ?? null;

  return {
    currentPhase,
    currentPlan,
    stateStatus,
    nextPhase,
    phases,
    workRemaining: nextPhase !== null,
  };
}

function resolveVerificationReport(root, directory) {
  const result = runQuery(root, resolveGsdTools(), ['verification.resolve-file', directory], { raw: false });
  const file = result.verification_file;
  return typeof file === 'string' && path.isAbsolute(file) && path.dirname(file) === directory ? file : null;
}

function verifiedGsdTools(root, gsdToolsPath) {
  const tools = resolveGsdTools(gsdToolsPath);
  const identity = runQuery(root, tools, ['runtime-identity']);
  expectResponse(identity.packageName === '@opengsd/gsd-core' && identity.version === GSD_VERSION,
    'runtime-identity', 'unsupported Core for the Relay boundary');
  return tools;
}

// Read the effective policy from the same pinned Core family used by the child.
function readPlanningPolicy(root, phase, runtime, { gsdToolsPath } = {}) {
  const home = runtime === 'claude'
    ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
    : process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const tools = verifiedGsdTools(root, gsdToolsPath ?? path.resolve(home, 'gsd-core/bin/gsd-tools.cjs'));
  const configPath = path.join(root, '.planning/config.json');
  if (fs.lstatSync(configPath, { throwIfNoEntry: false })) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expectResponse(config && typeof config === 'object' && !Array.isArray(config),
      'init.plan-phase', 'expected a project configuration object');
    for (const object of [config, ...(Object.hasOwn(config, 'workflow') ? [config.workflow] : [])]) {
      expectResponse(object && typeof object === 'object' && !Array.isArray(object) &&
        ['research', 'nyquist_validation'].every(key => !Object.hasOwn(object, key) || typeof object[key] === 'boolean'),
      'init.plan-phase', 'research and nyquist_validation settings must be booleans');
    }
  }
  const data = runQuery(root, tools, ['init.plan-phase', phase]);
  expectResponse(data.phase_found === true && phaseKey(data.phase_number) === phaseKey(phase) &&
    typeof data.research_enabled === 'boolean' && typeof data.nyquist_validation_enabled === 'boolean',
  'init.plan-phase', 'invalid effective research, Nyquist or phase evidence');
  expectResponse(data.research_enabled || !data.nyquist_validation_enabled, 'init.plan-phase',
    'Nyquist requires research in Core 1.21.0. Enable workflow.research before running Relay.');
  return { research: data.research_enabled, nyquist: data.nyquist_validation_enabled,
    directory: data.phase_dir, paddedPhase: data.padded_phase, phase: phaseKey(phase), tools };
}

function readPlanningValidation(root, policy) {
  const { directory, paddedPhase, phase, tools } = policy;
  const parent = path.join(root, '.planning', 'phases');
  expectResponse(typeof directory === 'string' && path.dirname(directory) === parent &&
    fs.realpathSync(directory) === directory && typeof paddedPhase === 'string' &&
    /^\d+(?:\.\d+)*$/.test(paddedPhase) && phaseKey(paddedPhase) === phase,
  'planning validation', 'unbound native phase directory');
  const file = path.join(directory, paddedPhase + '-VALIDATION.md');
  const research = path.join(directory, paddedPhase + '-RESEARCH.md');
  const report = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!report) return { digest: null, error: 'missing ' + path.basename(file) };
  const invalid = (error) => ({ digest: null, error });
  if (!report.isFile() || report.size === 0 || report.size > 524288) return invalid('malformed VALIDATION.md');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.ino !== report.ino || stat.dev !== report.dev) return invalid('VALIDATION.md changed while being opened');
    bytes = Buffer.alloc(report.size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== report.size) return invalid('VALIDATION.md changed while being read');
    bytes = bytes.subarray(0, report.size);
  } finally {
    fs.closeSync(fd);
  }
  const text = bytes.toString('utf8');
  const header = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const map = text.split(/^## Per-Task Verification Map[ \t]*$/m)[1]?.split(/^## /m)[0] ?? '';
  const rows = map.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('|') && line.endsWith('|'));
  if (!header || !['phase', 'status', 'nyquist_compliant'].every(key =>
    header.split(/\r?\n/).filter(line => new RegExp('^' + key + '\\s*:').test(line)).length === 1) ||
    rows.length < 3 || !/^\|[ |:-]+\|$/.test(rows[1]) || !/[a-z0-9]/i.test(rows[2])) return invalid('malformed VALIDATION.md');
  const data = runQuery(root, tools, ['frontmatter.get', file], { raw: false });
  if (phaseKey(String(data.phase)) !== phase) return invalid('VALIDATION.md identifies a different phase');
  if (!['draft', 'validated'].includes(data.status) ||
    ![true, false, 'true', 'false'].includes(data.nyquist_compliant)) return invalid('malformed VALIDATION.md');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const input = fs.lstatSync(research, { throwIfNoEntry: false });
  if (!input?.isFile()) return { digest, error: 'missing same-phase research for VALIDATION.md' };
  if (input.mtimeMs > report.mtimeMs) return { digest, error: 'VALIDATION.md is older than its research' };
  const current = fs.lstatSync(file);
  if (current.ino !== report.ino || current.dev !== report.dev || current.size !== report.size ||
    current.ctimeMs !== report.ctimeMs || current.mtimeMs !== report.mtimeMs) return invalid('VALIDATION.md changed while being verified');
  return { digest, error: null };
}

function readPhasePlanIndex(root, phase, { gsdToolsPath } = {}) {
  return runQuery(root, verifiedGsdTools(root, gsdToolsPath), ['phase-plan-index', phase]);
}

function readEvaluationScope(root, plan, { gsdToolsPath } = {}) {
  if (typeof plan !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(plan)) {
    throw new TypeError('Invalid GSD plan identifier');
  }
  return runQuery(root, verifiedGsdTools(root, gsdToolsPath), ['evaluation-scope', '--plan', plan, '--commits-only'], { verb: 'check' });
}

function readGsdFrontmatter(root, file) {
  return runQuery(root, verifiedGsdTools(root), ['frontmatter.get', file], { raw: false });
}

function readGsdHooks(root, point) {
  return runQuery(root, verifiedGsdTools(root), ['render-hooks', point], { verb: 'loop' });
}

function readGsdWorkflow(root) {
  return runQuery(root, verifiedGsdTools(root), ['config-get', 'workflow'], { raw: false });
}

function queryGsdPhaseAudit(root, command, ...args) {
  if (!['init.phase-op', 'verification.status', 'verification.fingerprint', 'phase.complete'].includes(command)) {
    throw new TypeError('Unsupported phase audit query');
  }
  return runQuery(root, verifiedGsdTools(root), [command, ...args], { raw: false });
}

function captureGsdCompletion(root, phase, observe, { gsdToolsPath } = {}) {
  return runQuery(root, verifiedGsdTools(root, gsdToolsPath), ['phase.complete', phase], { raw: false, observe });
}

module.exports = { readPlanningPolicy, readPlanningValidation, captureGsdCompletion, readGsdWorkflow, queryGsdPhaseAudit, readGsdHooks, readGsdFrontmatter, phaseKey, readGsdState, readPhasePlanIndex, readEvaluationScope, resolveVerificationReport };
