'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: yieldToSignals } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { readGsdState, readPlanningPolicy, readPlanningValidation } = require('./gsd.js');
const { runClaudeStep } = require('./adapters/claude.js');
const { runCodexStep } = require('./adapters/codex.js');
const { assertResumeBoundary, readDirtyPaths } = require('./resume-boundary.js');
const { isRelayRuntimePath } = require('./runtime-state.js');
const { auditReason, planningStopReason, runtimeDiagnostic } = require('./exit-diagnostics.js');

const EXIT_CODES = Object.freeze({
  COMPLETE: 0,
  NEEDS_HUMAN: 3,
  QUOTA_EXHAUSTED: 4,
  FAIL_SAFE: 5,
});

const OUTCOMES = Object.freeze({
  ADVANCED: 'ADVANCED',
  COMPLETE: 'COMPLETE',
  LIMIT: 'LIMIT',
  BLOCKED: 'BLOCKED',
  CRASHED: 'CRASHED',
});

const numericPhase = /^\d+(?:\.\d+)*$/;
const verificationStatuses = new Set([null, 'missing', 'stale', 'passed', 'gaps_found', 'human_needed']);

function requireState(condition, detail) {
  if (!condition) throw new TypeError(`Invalid public GSD state: ${detail}`);
}

function phaseFor(state) {
  requireState(state && typeof state === 'object', 'expected an object');
  requireState(typeof state.workRemaining === 'boolean', 'workRemaining must be boolean');
  if (!state.workRemaining) return null;

  requireState(typeof state.nextPhase === 'string' && numericPhase.test(state.nextPhase),
    'nextPhase must be a numeric phase identifier');
  requireState(Array.isArray(state.phases), 'phases must be an array');
  const phase = state.phases.find((candidate) => candidate?.id === state.nextPhase);
  requireState(phase && typeof phase.hasContext === 'boolean', 'next phase must have context evidence');
  return phase;
}

function requiresHuman(state, phase) {
  return state.stateStatus === 'blocked' || phase.verificationStatus === 'gaps_found' ||
    phase.verificationStatus === 'human_needed' || [...phase.plans.values()].some((plan) => plan.halted);
}

function publicStopCause(state, phase) {
  return state.phases?.find(({ id }) => id === phase)?.verificationStatus === 'gaps_found'
    ? 'verification-gap' : 'manual-failure';
}

function needsHuman(phase) {
  return {
    stage: 'needs-human',
    phase: phase?.id ?? null,
    wave: null,
    runtime: null,
    command: null,
    args: '',
    instructions: 'Public GSD evidence requires human review before the relay can choose a stage.',
    exitCode: EXIT_CODES.NEEDS_HUMAN,
  };
}

function descriptor({ stage, phase, wave = null, runtime, command, args, instructions }) {
  return { stage, phase, wave, runtime, command, args, instructions };
}

function selectNextStep(state, { verifyOnly = false } = {}) {
  const phase = phaseFor(state);
  if (!phase) {
    const complete = {
      stage: 'complete',
      phase: null,
      wave: null,
      runtime: null,
      command: null,
      args: '',
      instructions: 'No public GSD work remains.',
      exitCode: EXIT_CODES.COMPLETE,
    };
    return verifyOnly ? needsHuman(null) : complete;
  }

  requireState(Array.isArray(phase.plans), 'phase plans must be an array');
  requireState(typeof phase.roadmapComplete === 'boolean', 'roadmapComplete must be boolean');
  requireState(verificationStatuses.has(phase.verificationStatus), 'unknown verification status');
  for (const plan of phase.plans) {
    requireState(typeof plan?.id === 'string' && plan.id.length > 0 &&
      typeof plan.hasSummary === 'boolean' && typeof plan.halted === 'boolean' &&
      Number.isSafeInteger(plan.wave) && plan.wave >= 1, 'invalid plan evidence');
  }

  if (requiresHuman(state, phase)) return needsHuman(phase);

  if (phase.plans.length === 0) {
    if (verifyOnly) return needsHuman(phase);
    if (!phase.hasContext) {
      return descriptor({
        stage: 'discuss',
        phase: phase.id,
        runtime: 'claude',
        command: 'discuss-phase',
        args: `${phase.id} --auto`,
        instructions: 'Finish and commit CONTEXT.md, then stop before the native auto_advance step. Never invoke plan-phase.',
      });
    }
    return descriptor({
      stage: 'plan',
      phase: phase.id,
      runtime: 'claude',
      command: 'plan-phase',
      args: `${phase.id} --auto`,
      instructions: 'Finish and commit the plan artifacts, then stop before the native auto_advance step. Never invoke execute-phase. If required Nyquist evidence is missing, stop for manual review without disabling or bypassing Nyquist.',
    });
  }

  const incomplete = phase.plans.filter((plan) => !plan.hasSummary);
  if (incomplete.length > 0) {
    if (verifyOnly) return needsHuman(phase);
    const wave = Math.min(...incomplete.map((plan) => plan.wave));
    return descriptor({
      stage: 'execute',
      phase: phase.id,
      wave,
      runtime: 'codex',
      command: 'execute-phase',
      args: `${phase.id} --auto --wave ${wave} --no-transition`,
      instructions: `Execute only filtered wave ${wave}, then stop after the named filtered wave. Do not enter phase verification.`,
    });
  }

  if (phase.verificationStatus === 'missing' || phase.verificationStatus === 'stale' ||
    (phase.verificationStatus === 'passed' && !phase.roadmapComplete)) {
    return descriptor({
      stage: 'verify',
      phase: phase.id,
      runtime: 'claude',
      command: 'execute-phase',
      args: `${phase.id} --auto --no-transition`,
      instructions: 'Run execute-phase so its internal verifier can reconcile the phase, then stop before transition. Do not invoke verify-work.',
    });
  }
  return needsHuman(phase);
}

async function runAttempt(descriptor, runtime, adapters, options) {
  const adapter = adapters[runtime];
  if (typeof adapter !== 'function') throw new TypeError(`missing ${runtime} adapter`);
  return adapter(descriptor, options);
}

function gitOutput(repoRoot, args) {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function readGitHead(repoRoot) {
  const head = gitOutput(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error('Git did not return a commit ID');
  return head;
}

// --- Planning-progress mode -------------------------------------------------
// The relay's progress model treats a committed Git delta as "public progress".
// On a repo that gitignores .planning (e.g. immoadmin), GSD's doc-only stages can
// never commit their artifacts, so the relay runs in "local-planning mode": stage
// progress is read from disk and only the execute stages must still commit code.

function checkPlanningIgnored(repoRoot) {
  const result = spawnSync('git', ['check-ignore', '-q', '--', '.planning'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 5_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return true; // .planning is ignored
  if (result.status === 1) return false; // .planning is not ignored
  throw new Error(`git check-ignore exited with status ${result.status}`);
}

function isPlanningIgnored(repoRoot, { run = checkPlanningIgnored } = {}) {
  try {
    return run(repoRoot) === true;
  } catch {
    return false;
  }
}

// Whether .planning is in the Git index. A path can match an ignore RULE yet still be tracked
// (git keeps versioning what is already committed); such a repo is committed-mode, not local.
function checkPlanningTracked(repoRoot) {
  const result = spawnSync('git', ['ls-files', '--', '.planning'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 5_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ls-files exited with status ${result.status}`);
  return (result.stdout || '').trim() !== '';
}

function isPlanningTracked(repoRoot, { run = checkPlanningTracked } = {}) {
  try {
    return run(repoRoot) === true;
  } catch {
    // Unknown tracked-state biases to "tracked", i.e. committed mode — the guarded default —
    // so a transient ls-files failure never silently flips a repo into local mode.
    return true;
  }
}

function readPlanningConfig(repoRoot) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, '.planning', 'config.json'), 'utf8'));
}

function readCommitDocs(repoRoot, { read = readPlanningConfig } = {}) {
  try {
    const config = read(repoRoot);
    if (config && typeof config === 'object' && !Array.isArray(config)) return config.commit_docs;
    return undefined;
  } catch {
    return undefined;
  }
}

function classifyPlanningMode({ planningIgnored, commitDocs } = {}) {
  if (planningIgnored) {
    return {
      mode: 'local',
      planningIgnored: true,
      ok: true,
      message: 'planning mode=local (.planning is gitignored; stage progress is read from disk, execute stages still commit code)',
    };
  }
  // commit_docs must be boolean true (or absent) to run committed mode. Any other present value —
  // false, but also a malformed 0 / null / "false" — blocks: GSD will not commit the per-stage
  // planning progress the relay requires, and silently running as committed mode would only surface
  // later as a confusing mid-run FAIL_SAFE. An ABSENT key is GSD's documented default of true
  // (gsd-core settings: "default: true if absent"), i.e. committed mode — never blocked.
  if (commitDocs !== undefined && commitDocs !== true) {
    return {
      mode: 'blocked',
      planningIgnored: false,
      ok: false,
      message: 'planning mode=blocked: .planning is tracked but config.json sets commit_docs to a non-true value (it must be the boolean true; the string "true" and other truthy values are rejected), so GSD never commits the per-stage planning progress the relay requires. Set commit_docs:true, or switch to local-planning mode by both untracking .planning (git rm -r --cached .planning) and gitignoring it (.planning/ and .gsd/ in .gitignore).',
    };
  }
  return { mode: 'committed', planningIgnored: false, ok: true, message: null };
}

// Pure default for runPhaseLoop: assumes committed-mode without shelling out, mirroring
// the announceModel no-op so the hot loop and unit tests stay subprocess-free. The CLI
// entry point wires in defaultDetectPlanningMode (below), which does the real git probe.
function defaultCommittedModeDescriptor() {
  return { mode: 'committed', planningIgnored: false, ok: true, message: null };
}

function defaultDetectPlanningMode(repoRoot) {
  // Local mode means .planning lives only on disk. A path that is ignore-rule-matched but
  // still tracked in the index is NOT local — git keeps versioning it — so classify it as
  // committed and keep the per-commit planning-progress guard in force.
  const planningIgnored = isPlanningIgnored(repoRoot) && !isPlanningTracked(repoRoot);
  return classifyPlanningMode({
    planningIgnored,
    commitDocs: readCommitDocs(repoRoot),
  });
}

async function snapshotProgress(repoRoot, { readState, readHead }) {
  const [state, head] = await Promise.all([readState(repoRoot), readHead(repoRoot)]);
  return { state, head };
}

function phaseEvidence(phase) {
  return {
    id: phase.id,
    name: phase.name,
    hasContext: phase.hasContext,
    verificationStatus: phase.verificationStatus ?? 'missing',
    roadmapComplete: phase.roadmapComplete,
    complete: phase.complete === true,
    plans: new Map(phase.plans.map((plan) => [plan.id, plan])),
  };
}

function invalidDelta(reason) {
  return { outcome: 'invalid', reason };
}

function classifyProgressDelta(before, after, step, planningIgnored = false) {
  const prior = before.state.phases.map(phaseEvidence);
  const fresh = after.state.phases.map(phaseEvidence);
  const index = prior.findIndex((phase) => phase.id === step.phase);
  if (index === -1 || prior.length !== fresh.length ||
    prior.some((phase, i) => i !== index && !isDeepStrictEqual(phase, fresh[i]))) {
    return invalidDelta('another phase or the roadmap structure changed');
  }

  const oldPhase = prior[index];
  const phase = fresh[index];
  if (phase.id !== oldPhase.id || phase.name !== oldPhase.name) {
    return invalidDelta('the selected phase identity changed');
  }

  const autonomous = step.stage === 'autonomous';
  const addedContext = phase.hasContext && !oldPhase.hasContext;
  const verificationChanged = phase.verificationStatus !== oldPhase.verificationStatus ||
    phase.roadmapComplete !== oldPhase.roadmapComplete || phase.complete !== oldPhase.complete;
  if (oldPhase.hasContext && !phase.hasContext || addedContext && step.stage !== 'discuss' && !autonomous) {
    return invalidDelta('context changed outside the discuss stage');
  }
  if (verificationChanged && step.stage !== 'verify' && !autonomous) {
    return invalidDelta('verification or roadmap acceptance changed outside the verify stage');
  }

  if (oldPhase.roadmapComplete && !phase.roadmapComplete || oldPhase.complete && !phase.complete ||
    verificationChanged && (!verificationStatuses.has(phase.verificationStatus) ||
      phase.verificationStatus === 'missing' || phase.verificationStatus === 'stale' ||
      phase.plans.size === 0 || [...phase.plans.values()].some((plan) => !plan.hasSummary || plan.halted) ||
      phase.roadmapComplete && !oldPhase.roadmapComplete && !phase.complete ||
      phase.complete && (!phase.roadmapComplete || phase.verificationStatus !== 'passed'))) {
    return invalidDelta('verification or roadmap acceptance moved without matching plan evidence');
  }

  for (const [id, oldPlan] of oldPhase.plans) {
    const plan = phase.plans.get(id);
    if (!plan || plan.wave !== oldPlan.wave || oldPlan.hasSummary && !plan.hasSummary ||
      oldPlan.halted !== plan.halted && oldPlan.hasSummary) {
      return invalidDelta('an existing plan or summary was removed or changed');
    }
  }

  let planProgress = false;
  for (const [id, plan] of phase.plans) {
    const oldPlan = oldPhase.plans.get(id);
    if (!oldPlan) {
      if (!autonomous && (step.stage !== 'plan' || plan.hasSummary || plan.halted)) {
        return invalidDelta('plans were added outside the plan stage');
      }
      planProgress = true;
    }
    if (plan.hasSummary && !oldPlan?.hasSummary) {
      if (!autonomous && (step.stage !== 'execute' || step.wave !== plan.wave)) {
        return invalidDelta('summaries changed outside the selected execution wave');
      }
      planProgress = true;
    }
  }

  const nextPhase = fresh.find((candidate) => !candidate.complete)?.id ?? null;
  const { currentPhase } = after.state;
  if (after.state.nextPhase !== nextPhase || after.state.workRemaining !== (nextPhase !== null) ||
    before.state.nextPhase !== step.phase ||
    currentPhase !== before.state.currentPhase && currentPhase !== step.phase &&
      !(phase.complete && currentPhase === nextPhase)) {
    return invalidDelta('active phase moved beyond the selected phase boundary');
  }

  const advanced = addedContext || planProgress || verificationChanged;
  const headMoved = before.head !== after.head;
  // In local-planning mode a stage's gitignored docs can never become a commit, so a
  // disk-state advance with no HEAD move is tolerated here, for every stage. This is NOT
  // "no commit needed": runPhaseLoop re-checks the working tree on such an advance and
  // FAIL_SAFEs if the stage left novel uncommitted work (an execute, or an autonomous
  // failover, cut off before its commit). The reverse (HEAD moved, no stage progress) stays a fault.
  const tolerateUncommitted = planningIgnored && advanced && !headMoved;
  if (advanced !== headMoved && !tolerateUncommitted) {
    return invalidDelta(advanced ? 'public progress has no new Git commit' : 'Git HEAD moved without stage progress');
  }

  return { outcome: advanced ? 'advanced' : 'unchanged', blocked: requiresHuman(after.state, phase) };
}

function evidenceText(evidence) {
  const result = evidence?.result;
  return [result?.result, result?.error, evidence?.stderr]
    .filter((value) => typeof value === 'string')
    .join('\n');
}

// A safe-resume / worktree refusal (GSD's exit 42 or the gate text) is a hard human-only stop that
// depends only on the child's own evidence, never on whether the working tree advanced. In local
// mode a child can write a partial .planning advance and THEN refuse, so this must be detected
// independently of the progress delta — otherwise the disk advance would mask the refusal.
//
// This progress-independent check keys ONLY on signals that never appear on a clean advance: the
// structured exit code and the distinctive gate / root-refusal text. A loose transcript match for an
// "exited with code 42" line lives in refusalDetails (no-progress path) instead, so a healthy
// advancing stage whose transcript merely echoes such a line is not falsely halted.
function hardResumeRefusal(evidence) {
  const text = evidenceText(evidence);
  const rootRefusal = /^FATAL: (?:execute_waves entry is not inside a git worktree|orchestrator cwd is inside an agent worktree|cannot cd to orchestrator worktree|worktree (?:HEAD|base mismatch))\b/m;
  if (evidence?.exitCode === 42 || /^SAFE-RESUME GATE:/m.test(text) || rootRefusal.test(text)) {
    return { reason: 'safe-resume-or-worktree-refusal', hard: true };
  }
  return null;
}

function refusalDetails(delta, evidence) {
  if (delta.blocked) return { reason: 'public-gsd-blocked', hard: true };

  const hard = hardResumeRefusal(evidence);
  if (hard) return hard;
  const text = evidenceText(evidence);
  // No progress was made, so an exit-42 reported only in transcript text is a real refusal, not an echo.
  if (/^(?:executor )?exit(?:ed with code)? 42\b/im.test(text)) {
    return { reason: 'safe-resume-or-worktree-refusal', hard: true };
  }
  if (/\b(?:blocked|refus(?:e|al)|needs human|human (?:review|decision)|approval required)\b/i.test(text)) {
    return { reason: 'gsd-gate-or-refusal', hard: false };
  }
  if (evidence?.exitCode === 0) return { reason: 'clean-no-progress', hard: false };
  return null;
}

function classifyAttemptOutcome({ before, after, step, evidence, planningIgnored = false }) {
  const delta = classifyProgressDelta(before, after, step, planningIgnored);
  if (delta.outcome === 'invalid') {
    return { outcome: OUTCOMES.CRASHED, reason: delta.reason, invalid: true };
  }

  // A hard safe-resume/worktree refusal is a human-only stop regardless of any disk advance the child
  // wrote before refusing — surface it before the progress classification so a local-mode partial
  // .planning write cannot mask it as an ADVANCE. (Committed mode is unaffected: a refusal commits
  // nothing, so its delta was already 'unchanged' and refusalDetails caught the same signal.)
  const blocked = delta.outcome === 'unchanged' ? refusalDetails(delta, evidence) : hardResumeRefusal(evidence);
  if (blocked?.hard) return { outcome: OUTCOMES.BLOCKED, ...blocked };

  // A failed invocation can leave real progress. Leave it in place for manual
  // inspection without using it to authorise another provider launch.
  if (evidence?.timedOut || evidence?.cancelled || evidence?.signal || evidence?.spawnError ||
      evidence?.authFailed || evidence?.permissionDenials || evidence?.protocolError) {
    return { outcome: OUTCOMES.CRASHED, reason: 'abnormal-child-termination' };
  }
  if (evidence?.limit != null) return { outcome: OUTCOMES.LIMIT, reason: 'subscription-limit' };
  if (evidence?.quotaHint || evidence?.exitCode !== 0 || evidence?.result?.is_error === true) {
    return { outcome: OUTCOMES.CRASHED, reason: 'unverified-child-completion' };
  }

  const phase = after.state.phases.find((candidate) => candidate.id === step.phase);
  if (phase?.complete === true) return { outcome: OUTCOMES.COMPLETE, reason: 'selected-phase-complete' };
  if (delta.outcome === 'advanced') return { outcome: OUTCOMES.ADVANCED, reason: 'committed-stage-progress' };
  if (blocked) return { outcome: OUTCOMES.BLOCKED, ...blocked };
  return { outcome: OUTCOMES.CRASHED, reason: 'missing-normal-child-completion' };
}

function committedPlanningProgress(repoRoot, before, after) {
  // Public GSD queries read the worktree. An unrelated commit must not validate
  // a summary, context file, or other planning evidence left uncommitted.
  return gitOutput(repoRoot, ['diff', '--name-only', before.head, after.head, '--', '.planning']) !== '' &&
    gitOutput(repoRoot, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.planning']) === '';
}

// --- Resolved-model announcement (additive, print-only) ---------------------
// Before a work stage dispatches, print the GSD tier model it will actually
// use, so an operator can confirm the tier (a standard *-terra vs a premium
// *-sol) BEFORE the child spends subscription tokens. Never alters control flow.

const STAGE_AGENT = Object.freeze({
  plan: 'gsd-planner',
  execute: 'gsd-executor',
  verify: 'gsd-verifier',
  autonomous: 'gsd-executor',
  discuss: 'gsd-discuss-phase',
});

function agentForStage(stage) {
  return STAGE_AGENT[stage] ?? null;
}

// Locate a gsd-tools.cjs the relay can invoke directly. GSD Core is installed
// per-runtime (and sometimes in the project), so probe the usual homes in order.
function findGsdTools(repoRoot, { env = process.env, exists = fs.existsSync } = {}) {
  const home = os.homedir();
  const candidates = [
    path.join(env.CODEX_HOME || path.join(home, '.codex'), 'gsd-core', 'bin', 'gsd-tools.cjs'),
    path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'gsd-core', 'bin', 'gsd-tools.cjs'),
    path.join(repoRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'),
    path.join(repoRoot, '.codex', 'gsd-core', 'bin', 'gsd-tools.cjs'),
    path.join(repoRoot, '.claude', 'gsd-core', 'bin', 'gsd-tools.cjs'),
  ];
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      // ignore an unreadable candidate and keep probing
    }
  }
  return null;
}

// Resolve the tier model/effort a stage's primary agent dispatches, under the
// stage's own runtime. resolve-model reads the runtime from GSD_RUNTIME, so set
// it explicitly — otherwise an execute wave reports the Claude-side alias
// instead of the concrete Codex tier that actually spends the weekly quota.
function resolveStageModel(repoRoot, runtime, agent, {
  run = spawnSync, env = process.env, findTools = findGsdTools,
} = {}) {
  const tools = findTools(repoRoot, { env });
  if (!tools) throw new Error('gsd-tools.cjs not found');
  const result = run('node', [tools, 'query', 'resolve-model', agent, '--cwd', repoRoot], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    env: { ...env, GSD_RUNTIME: runtime },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`resolve-model exited ${result.status}: ${String(result.stderr || '').trim().slice(-200)}`);
  }
  const text = String(result.stdout || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('resolve-model produced no JSON');
  const parsed = JSON.parse(text.slice(start, end + 1));
  return { model: parsed.model, effort: parsed.effort, tier: parsed.tier };
}

// Print one operator-facing line naming the model a stage will dispatch. Purely
// additive: any failure degrades to a visible "unknown" note and never throws,
// so the phase loop's control flow, ownership and failover stay untouched.
function announceResolvedModel(attempt, runtime, {
  resolve = resolveStageModel,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const { stage, command, repoRoot } = attempt ?? {};
  if (!runtime || !command) return; // needs-human / complete / any null-runtime descriptor
  const agent = agentForStage(stage);
  if (!agent) return; // unknown stage — nothing to resolve
  try {
    const { model, effort, tier } = resolve(repoRoot, runtime, agent);
    log(`[relay] stage=${stage} runtime=${runtime} agent=${agent} model=${model} effort=${effort} tier=${tier}`);
  } catch (error) {
    const reason = (error && error.message ? error.message : String(error)).split('\n')[0].slice(0, 160);
    log(`[relay] stage=${stage} runtime=${runtime} agent=${agent} model=unknown (resolve-model unavailable: ${reason})`);
  }
}

async function runPhaseLoop({
  repoRoot,
  sourceEnv = process.env,
  readState = readGsdState,
  readHead = readGitHead,
  planningPolicy = readState === readGsdState ? readPlanningPolicy : null,
  adapters = { claude: runClaudeStep, codex: runCodexStep },
  signal,
  onProgress = () => {},
  onStop = () => {},
  selectStep = selectNextStep,
  prepareReissue = assertResumeBoundary,
  once = false,
  verifyOnly = false,
  trustProject = false,
  stderr = process.stderr,
  onReason = () => {},
  // No-op by default so the hot loop and existing tests stay pure (no subprocess);
  // the CLI entry point (bin/gsd-relay.js) wires in announceResolvedModel.
  announceModel = () => {},
  // Committed-mode by default so the hot loop and existing tests stay subprocess-free
  // (mirrors announceModel); the CLI entry point (bin/gsd-relay.js) wires in the real
  // defaultDetectPlanningMode, which shells out to git check-ignore. Injected in tests.
  detectPlanningMode = defaultCommittedModeDescriptor,
  // Local-mode failover: the PERSISTED seed dirty-path baseline, captured at `gsd-relay init` on the
  // clean seeded clone and read here once at loop start. Reading a recorded seed (not re-snapshotting
  // the live tree each launch) is what stops a prior crashed run's leftovers from masquerading as
  // seed dirt. bin wires runtime-state.readSeedBaseline; the loop fails closed when none is recorded.
  // Only consulted in local mode (committed mode never reads it). Injected in tests.
  readSeedBaseline = () => null,
  // Whether a seed FILE is present, used only to tailor the no-seed FAIL_SAFE guidance: readSeedBaseline
  // returns null for both an absent and a corrupt seed, but the fix differs (init captures when absent,
  // but refuses to re-capture over a present-but-corrupt file — so there the operator must remove it).
  // bin wires runtime-state.hasSeedBaseline; injected in tests.
  seedBaselinePresent = () => false,
  // Live working-tree dirty paths (tracked + untracked), for the advance-path novelty check. Defaults
  // to the same probe the resume boundary uses; injected in tests.
  readWorkingTreeDirtyPaths = readDirtyPaths,
} = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
    throw new TypeError('runPhaseLoop requires a repository path');
  }
  const snapshot = async () => {
    // Public GSD and Git queries can block while an operator signal is queued.
    try {
      return await snapshotProgress(repoRoot, { readState, readHead });
    } finally {
      if (signal) await yieldToSignals();
    }
  };
  let step;
  let runtime;
  let evidence;
  const stop = (code, reason, cause = code === EXIT_CODES.QUOTA_EXHAUSTED ? 'quota' : 'manual-failure', cleanupFailed = false) => {
    onStop({ cause, cleanupFailed });
    const location = step ? `${step.stage} phase ${step.phase} (${runtime ?? step.runtime ?? 'relay'})` : 'relay';
    const lines = [`${location}: ${reason}`];
    if (code === EXIT_CODES.NEEDS_HUMAN || code === EXIT_CODES.FAIL_SAFE) {
      const planning = planningStopReason(repoRoot);
      if (planning) lines.push(`  GSD STATE.md: ${planning}`);
      const diagnostic = runtimeDiagnostic(evidence);
      if (diagnostic) lines.push(`  ${runtime} reported: ${diagnostic}`);
    }
    const report = auditReason(lines.join('\n'));
    onReason(report);
    stderr.write(`${report}\n`);
    return code;
  };
  const interrupted = (cause = 'cancelled') => {
    const cleanupFailed = evidence?.lifecycle?.reaped === false || !!evidence?.lifecycle?.error;
    let reason = cause === 'timeout' ? 'Stage timeout expired.' : 'Relay interrupted by operator.';
    if (cleanupFailed) reason += ' The runtime process tree could not be confirmed reaped.';
    return stop(EXIT_CODES.NEEDS_HUMAN, reason, cause, cleanupFailed);
  };
  const prepare = async (baselineDirtyPaths = null) => {
    try {
      const result = await prepareReissue(repoRoot, { baselineDirtyPaths });
      return result?.allowed === false ? result : null;
    } catch (error) {
      return error?.result?.allowed === false ? error.result : { allowed: false, reason: 'resume-boundary-failed' };
    }
  };

  try {
    // Detected inside the try so an injected detector that throws funnels into the same
    // stop(FAIL_SAFE) path as every other error instead of rejecting runPhaseLoop.
    const planningMode = detectPlanningMode(repoRoot);
    if (!planningMode.ok) {
      return stop(EXIT_CODES.NEEDS_HUMAN, planningMode.message);
    }
    if (planningMode.message) stderr.write(`[relay] ${planningMode.message}\n`);
    const planningIgnored = planningMode.planningIgnored === true;
    // Load the recorded seed dirty-path baseline (local mode only): the set of paths the relay
    // tolerates being dirty. The resume boundary (on failover) and the advance-path novelty check both
    // refuse any dirty path NOT in this set — tracked OR untracked — since new uncommitted work is the
    // "dirty tree ... requires human resolution" AGENTS.md sends to a human. It is the seed RECORDED at
    // init (never re-snapshotted here), held CONSTANT for the run: a prior crashed run's leftovers are
    // not in it, so they are refused rather than absorbed. Genuinely benign output (build dirs, logs)
    // is gitignored and never appears in the probe, so there is nothing legitimate to tolerate beyond
    // the seed. Committed mode never reads a seed: there the boundary refuses any dirty tree, and
    // committedPlanningProgress already requires each stage's .planning evidence to be committed.
    let baselineDirtyPaths = null;
    if (planningIgnored) {
      const seed = readSeedBaseline(repoRoot);
      if (seed === null) {
        // Distinguish absent from corrupt so the guidance is actionable: init captures when absent,
        // but refuses to re-capture over a present-but-corrupt seed, so there it must be removed first
        // (telling the operator to "run init" on a corrupt seed would loop forever).
        return stop(EXIT_CODES.FAIL_SAFE, seedBaselinePresent(repoRoot)
          ? 'The recorded local-planning seed baseline is unreadable. Remove .gsd/gsd-relay-seed-baseline.json and run `gsd-relay init` on the clean seeded clone to re-capture it.'
          : 'No local-planning seed baseline is recorded for this clone. Run `gsd-relay init` on the clean seeded clone to capture it before running in local-planning mode.');
      }
      baselineDirtyPaths = new Set(seed);
    }
    // Novel dirty paths = the live working tree minus the recorded seed and the relay's own .gsd/ runtime files: the uncommitted work a stage
    // itself produced (or a prior crashed run left behind). Returns null if the status cannot be read.
    // Used on the advance path (below); the reissue path delegates the same comparison to the
    // baseline-aware resume boundary, which is handed the same seed.
    const novelDirtyPaths = () => {
      if (!planningIgnored) return [];
      const current = readWorkingTreeDirtyPaths(repoRoot);
      return current === null ? null : current.filter((dirtyPath) => !baselineDirtyPaths.has(dirtyPath) && !isRelayRuntimePath(dirtyPath));
    };

    // Pre-flight (INV-8): the novelty check and resume boundary otherwise only run AFTER an attempt
    // advances or on a reissue, so a prior crashed run's uncommitted leftovers would be swept into the
    // first dispatched child's commit (e.g. `git add -A`) and silently absorbed. In local mode, refuse
    // to dispatch anything onto a tree that already carries non-seed dirt. Committed mode is gated out
    // entirely (its boundary already refuses any dirty tree), so it performs no extra status read.
    if (planningIgnored) {
      const preexisting = novelDirtyPaths();
      if (preexisting === null) {
        return stop(EXIT_CODES.FAIL_SAFE, 'Could not read the working-tree status before the first local-planning stage (a git error, or a staged rename/copy, which is unsupported — commit or unstage it).');
      }
      if (preexisting.length > 0) {
        return stop(EXIT_CODES.FAIL_SAFE, `Found uncommitted work that is not part of the recorded seed baseline at the start of this local-planning run (commit, stash or remove it, or gitignore it if it is build output): ${preexisting.join(', ')}`, 'dirty-paths');
      }
    }

    const rawTimeout = sourceEnv.GSD_RELAY_STAGE_TIMEOUT_MS;
    if (rawTimeout !== undefined && (!/^[1-9][0-9]*$/.test(rawTimeout) || Number(rawTimeout) > 2147483647)) {
      return stop(EXIT_CODES.FAIL_SAFE, 'Invalid GSD_RELAY_STAGE_TIMEOUT_MS.');
    }
    const timeoutMs = rawTimeout === undefined ? undefined : Number(rawTimeout);
    if (signal?.aborted) return interrupted();
    let before = await snapshot();
    while (true) {
      if (signal?.aborted) return interrupted();
      evidence = undefined;
      step = selectStep(before.state, { verifyOnly });
      runtime = step.runtime;
      if (step.stage === 'complete') return EXIT_CODES.COMPLETE;
      if (step.stage === 'needs-human') return stop(EXIT_CODES.NEEDS_HUMAN, step.instructions, publicStopCause(before.state, step.phase));

      if (readHead === readGitHead) {
        const boundary = await prepare(baselineDirtyPaths);
        if (signal?.aborted) return interrupted();
        if (boundary) return stop(EXIT_CODES.NEEDS_HUMAN,
          `Resume boundary refused the launch (${boundary.reason}).`, boundary.paths?.length ? 'dirty-paths' : 'safe-resume');
      }
      const policy = planningPolicy && (step.stage === 'plan' || step.stage === 'execute')
        ? planningPolicy(repoRoot, step.phase, runtime) : null;
      const priorValidation = policy?.nyquist ? readPlanningValidation(repoRoot, policy) : null;
      if (step.stage === 'execute' && priorValidation?.error) {
        return stop(EXIT_CODES.NEEDS_HUMAN, `Required Nyquist planning evidence is unavailable: ${priorValidation.error}. Review the phase before executing it.`);
      }
      if (signal) await yieldToSignals();
      const attempt = Object.freeze({ ...step, repoRoot });
      if (signal?.aborted) return interrupted();
      const progress = { phase: String(attempt.phase), stage: attempt.stage, runtime, startedAt: Date.now() };
      onProgress(progress);
      const controller = new AbortController();
      const forwardAbort = () => controller.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });
      if (signal?.aborted) controller.abort();
      let timedOut = false;
      const expiresAt = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
      const expire = () => { timedOut = true; controller.abort(); };
      const timer = timeoutMs === undefined ? undefined : setTimeout(expire, timeoutMs);
      const checkInterruption = () => {
        if (!controller.signal.aborted && performance.now() >= expiresAt) expire();
        return controller.signal.aborted;
      };
      try {
        evidence = undefined;
        announceModel(attempt, runtime, { log: (line) => stderr.write(`${line}\n`) });
        // Deliver a signal that arrived while the synchronous model query was running.
        if (signal) await yieldToSignals();
        if (!checkInterruption()) {
          evidence = await runAttempt(attempt, runtime, adapters, { sourceEnv, signal: controller.signal, checkInterruption, trustProject: runtime === 'codex' && trustProject }).catch(() => ({
            spawnError: { code: 'ADAPTER_REJECTED' },
          }));
          checkInterruption();
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
      }
      if (signal?.aborted) return interrupted();
      if (timedOut) return interrupted('timeout');
      if (evidence?.spawnError?.code === 'CLAUDE_VERIFY_PROFILE_INVALID') return stop(EXIT_CODES.NEEDS_HUMAN, 'Invalid Claude verification profile.', 'manual-failure');
      if (evidence?.spawnError?.code === 'ADAPTER_REJECTED' || evidence?.lifecycle?.reaped === false || evidence?.lifecycle?.error ||
          (readHead === readGitHead && !evidence?.spawnError && evidence?.lifecycle?.reaped !== true)) {
        return stop(EXIT_CODES.NEEDS_HUMAN, 'The runtime process tree could not be confirmed reaped.', 'cleanup-failure', true);
      }
      if (evidence?.permissionDenials && step.stage === 'verify') {
        if (evidence.lifecycle?.reaped !== true) return stop(EXIT_CODES.NEEDS_HUMAN, 'The runtime process tree could not be confirmed reaped.', 'cleanup-failure', true);
        const current = await snapshot().catch(() => null);
        if (signal?.aborted) return interrupted();
        const gap = current && publicStopCause(current.state, step.phase) === 'verification-gap';
        const message = `Claude reported ${evidence.permissionDenials} tool permission denial(s) during verification.`;
        return stop(EXIT_CODES.NEEDS_HUMAN, gap ? `Public GSD evidence reports verification gaps. ${message}` : message, gap ? 'verification-gap' : 'permission-denied');
      }
      if (runtime === 'codex' && evidence?.preflightFailure) {
        return stop(EXIT_CODES.NEEDS_HUMAN, `Codex loopback preflight failed (${evidence.preflightFailure}). Check the selected sandbox permissions before retrying.`, evidence.preflightFailure === 'loopback bind denied' ? 'permission-denied' : 'manual-failure');
      }
      const after = await snapshot();
      if (signal?.aborted) return interrupted();
      const outcome = classifyAttemptOutcome({ before, after, step, evidence, planningIgnored });
      if (outcome.invalid) return stop(EXIT_CODES.FAIL_SAFE, outcome.reason);
      if (outcome.outcome !== OUTCOMES.ADVANCED && outcome.outcome !== OUTCOMES.COMPLETE) {
        if (outcome.hard) {
          return stop(EXIT_CODES.NEEDS_HUMAN, outcome.reason === 'public-gsd-blocked'
            ? 'Public GSD evidence requires human review.'
            : 'GSD refused a safe resume or repository boundary.', outcome.reason === 'public-gsd-blocked' ? publicStopCause(after.state, step.phase) : 'safe-resume');
        }

        const limited = outcome.outcome === OUTCOMES.LIMIT;
        const blocked = outcome.outcome === OUTCOMES.BLOCKED;
        if (evidence?.lifecycle?.reaped !== true) {
          return stop(EXIT_CODES.NEEDS_HUMAN, 'The runtime process tree could not be confirmed reaped.', 'cleanup-failure', true);
        }
        if (limited && before.head !== after.head &&
            readHead === readGitHead && !planningIgnored && !committedPlanningProgress(repoRoot, before, after)) {
          return stop(EXIT_CODES.FAIL_SAFE, 'The new commit does not account for the public planning progress.');
        }
        // The human-review gate reads GSD evidence; in local mode that evidence lives on disk, so
        // evaluate it on a limit even when no commit moved HEAD (a doc-stage limit never does).
        // Committed mode keeps the original HEAD-moved gating, so its behavior is unchanged.
        if (limited && (before.head !== after.head || planningIgnored) &&
            classifyProgressDelta(before, after, step, planningIgnored).blocked) {
          return stop(EXIT_CODES.NEEDS_HUMAN, 'Public GSD evidence requires human review.', publicStopCause(after.state, step.phase));
        }
        // The resume boundary is the single safety gate for failover. In local mode it is handed the
        // recorded seed baseline, so it tolerates the seeded tree but refuses to reissue onto any NEW
        // uncommitted path — tracked OR untracked — which is the "dirty tree with no progress" AGENTS.md
        // says needs a human. It still enforces every worktree-identity and agent-isolation check.
        // Committed mode passes no baseline, so it refuses any dirty tree.
        const boundary = await prepare(baselineDirtyPaths);
        if (signal?.aborted) return interrupted();
        if (boundary) {
          const paths = boundary.paths?.length ? `: ${boundary.paths.join(', ')}` : '';
          return stop(EXIT_CODES.NEEDS_HUMAN, `Resume boundary refused manual continuation (${boundary.reason})${paths}.`, boundary.paths?.length ? 'dirty-paths' : 'safe-resume');
        }

        if (limited) {
          return stop(EXIT_CODES.NEEDS_HUMAN, 'Subscription limit reported. Automatic handover is disabled. Inspect the checkout and resume manually.');
        }
        return stop(blocked ? EXIT_CODES.NEEDS_HUMAN : EXIT_CODES.FAIL_SAFE,
          'Runtime did not complete the stage with verified progress. Inspect the checkout and resume manually.');
      }

      if (step.stage === 'plan' && policy) {
        const current = planningPolicy(repoRoot, step.phase, runtime);
        if (!isDeepStrictEqual(policy, current)) {
          return stop(EXIT_CODES.FAIL_SAFE, 'The effective GSD planning policy or phase scope changed during planning.');
        }
        if (current.nyquist) {
          const validation = readPlanningValidation(repoRoot, current);
          if (validation.error || validation.digest === priorValidation.digest) {
            return stop(EXIT_CODES.NEEDS_HUMAN, `Required Nyquist planning evidence was not produced: ${validation.error ?? 'VALIDATION.md was unchanged'}. Review the phase before executing it.`);
          }
        }
      }
      const invalidCommit = readHead === readGitHead && !planningIgnored && !committedPlanningProgress(repoRoot, before, after);
      const novel = planningIgnored ? novelDirtyPaths() : [];
      if (signal) await yieldToSignals();
      if (signal?.aborted) return interrupted();
      if (invalidCommit) {
        return stop(EXIT_CODES.FAIL_SAFE, 'The new commit does not account for the public planning progress.');
      }
      // Local mode: after ANY advance — disk-only (HEAD unchanged) or committing (HEAD moved) — the
      // working tree must carry nothing dirty beyond the recorded seed. A novel path is new
      // uncommitted work: a disk-only stage cut off before its commit, a committing stage that left a
      // half-finished edit or new source unstaged (an incomplete commit), or a prior crashed run's
      // leftovers. All are the "dirty tree ... requires human resolution" AGENTS.md sends to a human,
      // and tolerating any of them would let a later failover resume onto in-progress work. Genuinely
      // benign output (build dirs, logs, caches) is gitignored, so it never appears in the probe and
      // never trips this; a NON-ignored novel path is real work and halts for a human. The seed stays
      // constant: committing a seed path, then re-dirtying it, is still tolerated (it remains in the
      // seed), but anything new is not.
      if (planningIgnored) {
        if (novel === null) return stop(EXIT_CODES.FAIL_SAFE, 'Could not read the working-tree status after a local-planning stage (a git error, or a staged rename/copy, which is unsupported — commit or unstage it).');
        if (novel.length > 0) {
          return stop(EXIT_CODES.FAIL_SAFE, `A local-planning stage left new uncommitted work (commit it, or gitignore it if it is build output): ${novel.join(', ')}`, 'dirty-paths');
        }
      }
      const delta = classifyProgressDelta(before, after, step, planningIgnored);
      if (delta.blocked) return stop(EXIT_CODES.NEEDS_HUMAN, 'Public GSD evidence requires human review.', publicStopCause(after.state, step.phase));
      if (outcome.outcome === OUTCOMES.COMPLETE) return EXIT_CODES.COMPLETE;
      if (once || verifyOnly || !after.state.workRemaining) return EXIT_CODES.COMPLETE;
      before = after;
    }
  } catch (error) {
    if (signal) await yieldToSignals();
    if (signal?.aborted) return interrupted();
    return stop(EXIT_CODES.FAIL_SAFE, error.message);
  }
}

module.exports = {
  EXIT_CODES, OUTCOMES,
  classifyAttemptOutcome, classifyProgressDelta, selectNextStep, runAttempt, runPhaseLoop,
  agentForStage, findGsdTools, resolveStageModel, announceResolvedModel,
  isPlanningIgnored, isPlanningTracked, readCommitDocs, classifyPlanningMode, defaultDetectPlanningMode,
};
