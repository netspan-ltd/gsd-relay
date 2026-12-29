'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// Isolate real-git fixtures from the machine's global/system git config (gpgsign, hooksPath, ...).
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const {
  EXIT_CODES, OUTCOMES, runPhaseLoop, classifyProgressDelta, classifyAttemptOutcome,
  isPlanningIgnored, isPlanningTracked, readCommitDocs, classifyPlanningMode, defaultDetectPlanningMode,
} = require('../orchestrator.js');

// --- isPlanningIgnored -------------------------------------------------------

test('isPlanningIgnored reflects the injected check and swallows errors', () => {
  assert.equal(isPlanningIgnored('/repo', { run: () => true }), true);
  assert.equal(isPlanningIgnored('/repo', { run: () => false }), false);
  assert.equal(isPlanningIgnored('/repo', { run: () => { throw new Error('git missing'); } }), false);
});

test('isPlanningTracked reflects the injected check and biases to tracked on error', () => {
  assert.equal(isPlanningTracked('/repo', { run: () => true }), true);
  assert.equal(isPlanningTracked('/repo', { run: () => false }), false);
  // Unknown tracked-state → assume tracked (committed mode, the guarded default).
  assert.equal(isPlanningTracked('/repo', { run: () => { throw new Error('git missing'); } }), true);
});

// --- readCommitDocs ----------------------------------------------------------

test('readCommitDocs returns the config flag, or undefined on any problem', () => {
  assert.equal(readCommitDocs('/repo', { read: () => ({ commit_docs: false }) }), false);
  assert.equal(readCommitDocs('/repo', { read: () => ({ commit_docs: true }) }), true);
  assert.equal(readCommitDocs('/repo', { read: () => ({}) }), undefined);
  assert.equal(readCommitDocs('/repo', { read: () => 'not-an-object' }), undefined);
  assert.equal(readCommitDocs('/repo', { read: () => { throw new Error('ENOENT'); } }), undefined);
});

// --- classifyPlanningMode ----------------------------------------------------

test('classifyPlanningMode routes gitignored planning to local mode', () => {
  const mode = classifyPlanningMode({ planningIgnored: true, commitDocs: false });
  assert.equal(mode.mode, 'local');
  assert.equal(mode.planningIgnored, true);
  assert.equal(mode.ok, true);
  assert.match(mode.message, /mode=local/);
});

test('classifyPlanningMode blocks tracked planning with any non-truthy commit_docs', () => {
  for (const commitDocs of [false, 0, null, '', 'false']) {
    const mode = classifyPlanningMode({ planningIgnored: false, commitDocs });
    assert.equal(mode.mode, 'blocked', `commit_docs=${JSON.stringify(commitDocs)} should block`);
    assert.equal(mode.ok, false);
    assert.match(mode.message, /commit_docs/);
  }
});

test('classifyPlanningMode treats committable tracked planning as committed and silent', () => {
  for (const commitDocs of [true, undefined]) {
    const mode = classifyPlanningMode({ planningIgnored: false, commitDocs });
    assert.equal(mode.mode, 'committed');
    assert.equal(mode.ok, true);
    assert.equal(mode.message, null);
  }
});

// INV-1 against a real repository: gitignored + untracked is local; a TRACKED .planning is never local,
// even when an ignore rule also matches it.
test('defaultDetectPlanningMode: gitignored+untracked is local, tracked is never local (INV-1)', (t) => {
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
    assert.equal(result.status, 0, result.stderr);
  };
  const makeRepo = (config) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-mode-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    git(root, 'init');
    git(root, 'config', 'user.name', 'Fixture');
    git(root, 'config', 'user.email', 'fixture@example.test');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(root, '.planning'));
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));
    fs.writeFileSync(path.join(root, 'README.md'), 'x\n');
    return root;
  };

  // Ignored and never added: local.
  const local = makeRepo({ commit_docs: false });
  fs.writeFileSync(path.join(local, '.gitignore'), '.planning/\n');
  git(local, 'add', '.gitignore', 'README.md');
  git(local, 'commit', '-m', 'init');
  assert.equal(defaultDetectPlanningMode(local).mode, 'local');

  // Ignore rule present but .planning already tracked (force-added): never local.
  for (const [commitDocs, expected] of [[true, 'committed'], [false, 'blocked']]) {
    const tracked = makeRepo({ commit_docs: commitDocs });
    fs.writeFileSync(path.join(tracked, '.gitignore'), '.planning/\n');
    git(tracked, 'add', '.gitignore', 'README.md');
    git(tracked, 'add', '-f', '.planning/config.json');
    git(tracked, 'commit', '-m', 'init');
    const mode = defaultDetectPlanningMode(tracked);
    assert.notEqual(mode.mode, 'local');
    assert.equal(mode.planningIgnored, false);
    assert.equal(mode.mode, expected);
  }
});

// --- classifyProgressDelta stage-aware tolerance ----------------------------

function snapshot({ head, hasContext, complete = false }) {
  const phase = { id: '6', name: 'Phase 6', hasContext, plans: [], verificationStatus: 'missing', roadmapComplete: false, complete };
  return { head, state: { workRemaining: !complete, nextPhase: complete ? null : '6', currentPhase: undefined, phases: [phase] } };
}

test('classifyProgressDelta tolerates a no-commit disk advance in local mode', () => {
  const head = 'a'.repeat(40);
  const before = snapshot({ head, hasContext: false });
  const after = snapshot({ head, hasContext: true }); // context written to gitignored .planning, HEAD unchanged

  // Local mode: the disk advance is accepted for the stage that produced it (discuss) and
  // for the autonomous failover. The separate tracked-tree guard in runPhaseLoop — not this
  // pure classifier — is what rejects uncommitted code (e.g. execute/autonomous cut off
  // before its commit).
  assert.equal(classifyProgressDelta(before, after, { stage: 'discuss', phase: '6' }, true).outcome, 'advanced');
  assert.equal(classifyProgressDelta(before, after, { stage: 'autonomous', phase: '6' }, true).outcome, 'advanced');

  // Committed mode: the same uncommitted advance is a fault.
  const strict = classifyProgressDelta(before, after, { stage: 'discuss', phase: '6' }, false);
  assert.equal(strict.outcome, 'invalid');
  assert.match(strict.reason, /no new Git commit/);
});

// --- classifyAttemptOutcome: a local-mode disk advance must come from a clean child ---

test('classifyAttemptOutcome treats a crashed child\'s no-commit disk advance as CRASHED, not ADVANCED', () => {
  const head = 'a'.repeat(40);
  const before = snapshot({ head, hasContext: false });
  const after = snapshot({ head, hasContext: true }); // disk advance (gitignored .planning), HEAD unchanged
  const step = { stage: 'discuss', phase: '6' };

  // A clean exit vouches for the disk advance: ADVANCED.
  assert.equal(
    classifyAttemptOutcome({ before, after, step, evidence: { exitCode: 0 }, planningIgnored: true }).outcome,
    OUTCOMES.ADVANCED,
  );

  // Abnormal termination with no commit to vouch for it: GSD's state query may be reading a partial
  // write from a dead child, so it must not be trusted as stage progress.
  for (const evidence of [{ exitCode: 1 }, { signal: 'SIGKILL' }, { spawnError: { code: 'EPIPE' } }]) {
    const outcome = classifyAttemptOutcome({ before, after, step, evidence, planningIgnored: true });
    assert.equal(outcome.outcome, OUTCOMES.CRASHED, `${JSON.stringify(evidence)} must crash`);
    assert.equal(outcome.reason, evidence.exitCode ? 'unverified-child-completion' : 'abnormal-child-termination');
  }

  // Committed progress remains available to the operator but must not authorise a new dispatch.
  const committed = snapshot({ head: 'b'.repeat(40), hasContext: true });
  assert.equal(
    classifyAttemptOutcome({ before, after: committed, step, evidence: { exitCode: 1 }, planningIgnored: true }).outcome,
    OUTCOMES.CRASHED,
  );

  // A typed limit can be reported without enabling failover.
  assert.equal(
    classifyAttemptOutcome({ before, after, step, evidence: { exitCode: 1, limit: { source: 't' } }, planningIgnored: true }).outcome,
    OUTCOMES.LIMIT,
  );

  // A safe-resume refusal (exit 42) after a partial disk advance is a hard human-only stop, not a
  // retriable crash — the disk advance must not mask it.
  const refusal = classifyAttemptOutcome({ before, after, step, evidence: { exitCode: 42 }, planningIgnored: true });
  assert.equal(refusal.outcome, OUTCOMES.BLOCKED);
  assert.equal(refusal.hard, true);
});

test('classifyAttemptOutcome requires a clean exit for a local-mode disk-only phase completion', () => {
  const head = 'a'.repeat(40);
  const planState = (overrides) => ({
    head,
    state: {
      workRemaining: !overrides.complete, nextPhase: overrides.complete ? null : '6', currentPhase: undefined,
      phases: [{
        id: '6', name: 'Phase 6', hasContext: true,
        plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: false }],
        verificationStatus: overrides.verificationStatus, roadmapComplete: overrides.complete, complete: overrides.complete,
      }],
    },
  });
  const before = planState({ complete: false, verificationStatus: 'missing' });
  const after = planState({ complete: true, verificationStatus: 'passed' }); // phase-complete on disk, HEAD unchanged
  const step = { stage: 'verify', phase: '6' };

  // Clean exit: the disk-only completion is trusted.
  assert.equal(
    classifyAttemptOutcome({ before, after, step, evidence: { exitCode: 0 }, planningIgnored: true }).outcome,
    OUTCOMES.COMPLETE,
  );
  // Abnormally terminated (e.g. SIGKILLed mid-write): a partial completion GSD reads as done must not
  // report the milestone finished — it is a crash (this branch runs BEFORE the advanced gate).
  assert.equal(
    classifyAttemptOutcome({ before, after, step, evidence: { signal: 'SIGKILL' }, planningIgnored: true }).outcome,
    OUTCOMES.CRASHED,
  );
  // Track committed data for inspection instead of advancing after a failed child.
  const afterCommitted = { ...after, head: 'b'.repeat(40) };
  assert.equal(
    classifyAttemptOutcome({ before, after: afterCommitted, step, evidence: { exitCode: 1 }, planningIgnored: false }).outcome,
    OUTCOMES.CRASHED,
  );
});

// --- R2: the up-front hard-refusal keys on structured signals, not transcript echo ---

test('classifyAttemptOutcome does not hard-stop an advancing stage whose transcript merely echoes exit 42', () => {
  const head = 'a'.repeat(40);
  const echo = { exitCode: 0, result: { result: 'ran the gate script\nexecutor exited with code 42 (echoed log line)\ndone' } };
  const step = { stage: 'discuss', phase: '6' };

  // Local mode: a clean disk advance whose transcript echoes the line is ADVANCED.
  const localOutcome = classifyAttemptOutcome({
    before: snapshot({ head, hasContext: false }), after: snapshot({ head, hasContext: true }),
    step, evidence: echo, planningIgnored: true,
  });
  assert.equal(localOutcome.outcome, OUTCOMES.ADVANCED);
  assert.notEqual(localOutcome.hard, true);

  // A phase-complete delta with the same echo is COMPLETE.
  const planState = (complete) => ({
    head,
    state: {
      workRemaining: !complete, nextPhase: complete ? null : '6', currentPhase: undefined,
      phases: [{
        id: '6', name: 'Phase 6', hasContext: true,
        plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: false }],
        verificationStatus: complete ? 'passed' : 'missing', roadmapComplete: complete, complete,
      }],
    },
  });
  assert.equal(
    classifyAttemptOutcome({
      before: planState(false), after: planState(true), step: { stage: 'verify', phase: '6' },
      evidence: echo, planningIgnored: true,
    }).outcome,
    OUTCOMES.COMPLETE,
  );
});

test('classifyAttemptOutcome pins the committed-mode echo case: a committing advance echoing exit 42 is ADVANCED', () => {
  // The one intended committed-visible change (CONTEXT R2): previously BLOCKED up front by the loose
  // transcript regex, now ADVANCED because the commit moved HEAD and the child exited cleanly.
  const before = snapshot({ head: 'a'.repeat(40), hasContext: false });
  const after = snapshot({ head: 'b'.repeat(40), hasContext: true });
  const outcome = classifyAttemptOutcome({
    before, after, step: { stage: 'discuss', phase: '6' },
    evidence: { exitCode: 0, result: { result: 'Executor exited with code 42' } }, planningIgnored: false,
  });
  assert.equal(outcome.outcome, OUTCOMES.ADVANCED);
});

test('classifyAttemptOutcome hard-stops on a structured exit 42 and on the distinctive gate text', () => {
  const head = 'a'.repeat(40);
  const before = snapshot({ head, hasContext: false });
  const step = { stage: 'discuss', phase: '6' };
  for (const planningIgnored of [false, true]) {
    const after = snapshot({ head, hasContext: false });
    const structured = classifyAttemptOutcome({ before, after, step, evidence: { exitCode: 42 }, planningIgnored });
    assert.equal(structured.outcome, OUTCOMES.BLOCKED);
    assert.equal(structured.hard, true);

    const gate = classifyAttemptOutcome({
      before, after, step, planningIgnored,
      evidence: { exitCode: 0, result: { result: 'noise\nSAFE-RESUME GATE: dirty worktree\nmore' } },
    });
    assert.equal(gate.outcome, OUTCOMES.BLOCKED);
    assert.equal(gate.hard, true);

    const fatal = classifyAttemptOutcome({
      before, after, step, planningIgnored,
      evidence: { exitCode: 0, stderr: 'FATAL: orchestrator cwd is inside an agent worktree' },
    });
    assert.equal(fatal.outcome, OUTCOMES.BLOCKED);
    assert.equal(fatal.hard, true);
  }
});

test('classifyAttemptOutcome hard-stops a disk advance whose transcript carries a GSD worktree exit-42 FATAL', () => {
  // A nested GSD executor's `worktree_branch_check` exits 42, but the relay adapter reports the CLI's own
  // exit code (0), so the refusal reaches the relay only as transcript text — after a partial local disk advance.
  const head = 'a'.repeat(40);
  const before = snapshot({ head, hasContext: false });
  const after = snapshot({ head, hasContext: true }); // partial local-mode disk advance, HEAD unchanged
  const fatals = [
    'FATAL: worktree base mismatch — HEAD is abc123, expected def456. Orchestrator owns recovery; sub-agent refuses to rewrite the worktree (#48).',
    "FATAL: worktree HEAD on 'main' (expected agent-* ...)",
    "FATAL: worktree HEAD 'main' is not in the agent-* / worktree-agent-* / worktree-wf_* namespace",
  ];
  for (const fatal of fatals) {
    const outcome = classifyAttemptOutcome({
      before, after, step: { stage: 'discuss', phase: '6' }, planningIgnored: true,
      evidence: { exitCode: 0, result: { result: `ran executor\n${fatal}\nexit 42` } },
    });
    assert.equal(outcome.outcome, OUTCOMES.BLOCKED, fatal);
    assert.equal(outcome.hard, true, fatal);
  }
});

test('classifyAttemptOutcome keeps the round-3 property: exit 42 after a partial disk advance is hard BLOCKED', () => {
  const head = 'a'.repeat(40);
  const before = snapshot({ head, hasContext: false });
  const after = snapshot({ head, hasContext: true }); // partial local-mode disk advance, HEAD unchanged
  const outcome = classifyAttemptOutcome({
    before, after, step: { stage: 'discuss', phase: '6' }, evidence: { exitCode: 42 }, planningIgnored: true,
  });
  assert.equal(outcome.outcome, OUTCOMES.BLOCKED);
  assert.equal(outcome.hard, true);
});

test('classifyAttemptOutcome still hard-stops a no-progress attempt reporting exit 42 only in transcript text', () => {
  const head = 'a'.repeat(40);
  const before = snapshot({ head, hasContext: false });
  const after = snapshot({ head, hasContext: false }); // no progress
  for (const planningIgnored of [false, true]) {
    const outcome = classifyAttemptOutcome({
      before, after, step: { stage: 'discuss', phase: '6' }, planningIgnored,
      evidence: { exitCode: 1, result: { error: 'Executor exited with code 42' } },
    });
    assert.equal(outcome.outcome, OUTCOMES.BLOCKED);
    assert.equal(outcome.hard, true);
  }
});

// --- runPhaseLoop integration: local & blocked modes ------------------------

function loopState({ hasContext }) {
  const phase = Object.freeze({
    id: '6', name: 'Phase 6', hasContext, plans: Object.freeze([]),
    verificationStatus: 'missing', roadmapComplete: false, complete: false,
  });
  return Object.freeze({ workRemaining: true, nextPhase: '6', currentPhase: undefined, phases: Object.freeze([phase]) });
}

// A working-tree reader whose FIRST read (the loop-start pre-flight) sees the pre-advance tree and
// whose later reads (post-advance / post-dispatch) see the tree the stage left behind.
function dirtyAfterPreflight(atStart, later) {
  let reads = 0;
  return () => (reads++ === 0 ? atStart : later);
}

test('runPhaseLoop advances a doc stage with no commit when planning is local', async () => {
  const states = [
    loopState({ hasContext: false }), // initial snapshot: discuss needed
    loopState({ hasContext: true }),  // after discuss: context on disk, no commit
  ];
  let reads = 0;
  const stderr = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    once: true,
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
    readState: () => states[Math.min(reads++, states.length - 1)],
    readHead: () => 'a'.repeat(40), // HEAD never moves
    readSeedBaseline: () => [], // clean seed; the doc advance adds no novel tracked/untracked path
    readWorkingTreeDirtyPaths: () => [],
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
      codex: async () => { throw new Error('discuss runs on claude'); },
    },
  });
  assert.equal(exit, EXIT_CODES.COMPLETE);
  assert.ok(stderr.some((l) => /mode=local/.test(l)), 'prints the local-mode notice');
});

test('runPhaseLoop stops NEEDS_HUMAN when the resume boundary refuses a local-mode reissue', async () => {
  // A quota LIMIT with no committed progress reaches the resume boundary. In local mode the boundary
  // is baseline-aware; here it refuses (a NEW dirty path appeared vs the loop-start baseline — e.g.
  // an untracked source file the stage wrote), so the relay stops for a human rather than failing
  // over onto in-progress work.
  const snaps = [
    { state: execState(), head: 'h0' },
    { state: execState(), head: 'h0' }, // no progress + same HEAD -> LIMIT -> reissue path
  ];
  let idx = 0;
  const stderr = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
    readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
    readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
    readSeedBaseline: () => ['seeded'],
    readWorkingTreeDirtyPaths: dirtyAfterPreflight(['seeded'], ['seeded', 'src/new.ts']),
    prepareReissue: async () => ({ allowed: false, reason: 'dirty-working-tree', paths: ['src/new.ts'] }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => assert.fail('automatic successor must not run'),
      codex: async () => ({ exitCode: 0, limit: { source: 'test' }, lifecycle: { reaped: true } }),
    },
  });
  assert.equal(exit, EXIT_CODES.NEEDS_HUMAN);
  assert.ok(stderr.some((l) => /Resume boundary refused/.test(l)), 'explains the boundary refusal');
});

for (const [label, present, pattern] of [
  ['no local-mode seed baseline is recorded', () => false, /No local-planning seed baseline is recorded/],
  ['the local-mode seed baseline is present but unreadable', () => true, /unreadable\. Remove \.gsd\/gsd-relay-seed-baseline\.json/],
]) {
  test(`runPhaseLoop FAIL_SAFEs when ${label}`, async () => {
    // The recorded seed baseline is mandatory in local mode. A null read stops the run rather than
    // proceeding blind; the guidance differs by whether a (corrupt) seed file is present, since init
    // re-captures only when none exists — telling the operator to run init over a corrupt seed loops.
    const stderr = [];
    let dispatched = false;
    const exit = await runPhaseLoop({
      repoRoot: '/fixture',
      once: true,
      detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
      readState: () => loopState({ hasContext: false }),
      readHead: () => 'a'.repeat(40),
      readSeedBaseline: () => null,
      seedBaselinePresent: present,
      prepareReissue: async () => ({ allowed: true }),
      stderr: { write: (line) => stderr.push(line) },
      adapters: {
        claude: async () => { dispatched = true; return { exitCode: 0, lifecycle: { reaped: true } }; },
        codex: async () => { dispatched = true; return { exitCode: 0, lifecycle: { reaped: true } }; },
      },
    });
    assert.equal(exit, EXIT_CODES.FAIL_SAFE);
    assert.equal(dispatched, false, 'does not dispatch a stage without a usable seed baseline');
    assert.ok(stderr.some((l) => pattern.test(l)), 'gives actionable guidance');
  });
}

function execState({ summarized = false } = {}) {
  const phase = Object.freeze({
    id: '6', name: 'Phase 6', hasContext: true,
    plans: Object.freeze([Object.freeze({ id: '06-01', wave: 1, hasSummary: summarized, halted: false })]),
    verificationStatus: 'missing', roadmapComplete: false, complete: false,
  });
  return Object.freeze({ workRemaining: true, nextPhase: '6', currentPhase: undefined, phases: Object.freeze([phase]) });
}

test('runPhaseLoop stops quota results on a seeded dirty tree, handing the loop-start baseline to the boundary', async () => {
  // A valid seed helps the operator recover; it does not approve another child.
  const snaps = [
    { state: execState(), head: 'h0' },
    { state: execState(), head: 'h0' }, // no state progress + same HEAD -> LIMIT
    { state: execState(), head: 'h0' },
  ];
  let idx = 0;
  const seenBaselines = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
    readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
    readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
    readSeedBaseline: () => ['.env.worktree', 'src/payment.service.ts'],
    readWorkingTreeDirtyPaths: () => ['.env.worktree', 'src/payment.service.ts'],
    prepareReissue: async (_root, opts) => { seenBaselines.push(opts?.baselineDirtyPaths); return { allowed: true }; },
    stderr: { write: () => {} },
    adapters: {
      claude: async () => assert.fail('automatic successor must not run'),
      codex: async () => ({ exitCode: 0, limit: { source: 'test' }, lifecycle: { reaped: true } }),
    },
  });
  assert.equal(exit, EXIT_CODES.NEEDS_HUMAN);
  assert.ok(seenBaselines.length > 0, 'the resume boundary was consulted on reissue');
  assert.ok(seenBaselines.every((b) => b instanceof Set && b.has('.env.worktree') && b.has('src/payment.service.ts')),
    'the loop-start dirty-path baseline is handed to the boundary');
});

test('runPhaseLoop FAIL_SAFEs a local-mode disk advance that left uncommitted code (no HEAD move)', async () => {
  // An execute stage writes its summary to gitignored .planning (state advances) but is cut off
  // before committing its code, so HEAD does not move and a new source file sits uncommitted. The
  // advance-path guard sees a novel dirty path with no commit progress and stops for a human rather
  // than dispatching the next stage on top of the in-progress code.
  const snaps = [
    { state: execState(), head: 'h0' },
    { state: execState({ summarized: true }), head: 'h0' }, // summary on disk, HEAD unchanged
  ];
  let idx = 0;
  const stderr = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    once: true,
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
    readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
    readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
    // Clean seed; the advance leaves a novel uncommitted path in the live tree.
    readSeedBaseline: () => [],
    readWorkingTreeDirtyPaths: dirtyAfterPreflight([], ['src/uncommitted.ts']),
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
      codex: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
    },
  });
  assert.equal(exit, EXIT_CODES.FAIL_SAFE);
  assert.ok(stderr.some((l) => l.includes('left new uncommitted work (commit it, or gitignore it if it is build output): src/uncommitted.ts')), 'names the novel path');
});

const doneState = Object.freeze({
  workRemaining: false, nextPhase: null, currentPhase: undefined,
  phases: Object.freeze([Object.freeze({
    id: '6', name: 'Phase 6', hasContext: true,
    plans: Object.freeze([Object.freeze({ id: '06-01', wave: 1, hasSummary: true, halted: false })]),
    verificationStatus: 'passed', roadmapComplete: true, complete: true,
  })]),
});

test('runPhaseLoop completes a committing stage that leaves only seed/ignored dirt', async () => {
  // Execute commits (HEAD moves) and the tree carries only the recorded seed dirt (its benign build
  // output is gitignored and invisible to the probe). The advance-path guard sees no novel path, so
  // the healthy run proceeds to COMPLETE — no false halt.
  const snaps = [
    { state: execState(), head: 'h0' },                      // before step 1 (execute)
    { state: execState({ summarized: true }), head: 'h1' },  // execute committed: summary + HEAD moved
    { state: doneState, head: 'h1' },                        // verify: disk advance, HEAD unchanged
  ];
  let idx = 0;
  const stderr = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
    readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
    readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
    readSeedBaseline: () => ['.env.worktree'],                 // seed dirt
    readWorkingTreeDirtyPaths: () => ['.env.worktree'],        // only the seed path remains dirty
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
      codex: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
    },
  });
  assert.equal(exit, EXIT_CODES.COMPLETE);
  assert.ok(!stderr.some((l) => /uncommitted work/.test(l)), 'does not halt on seed dirt');
});

for (const leftover of ['src/payment.service.ts', 'src/helper.ts']) {
  test(`runPhaseLoop FAIL_SAFEs when a committing stage leaves novel non-ignored work (${leftover})`, async () => {
    // Execute commits its summary (HEAD moves) but leaves a non-ignored path uncommitted — a tracked
    // half-edit or a new untracked source file (an incomplete commit). Either is novel vs the seed, so
    // the run halts for a human rather than a later failover resuming onto in-progress work. (Benign
    // build output would be gitignored and never reach this probe.)
    const snaps = [
      { state: execState(), head: 'h0' },                      // before step 1 (execute)
      { state: execState({ summarized: true }), head: 'h1' },  // execute committed: summary + HEAD moved
      { state: doneState, head: 'h1' },
    ];
    let idx = 0;
    const stderr = [];
    const exit = await runPhaseLoop({
      repoRoot: '/fixture',
      detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: '[relay] planning mode=local' }),
      readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
      readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
      readSeedBaseline: () => [], // clean seed
      readWorkingTreeDirtyPaths: dirtyAfterPreflight([], [leftover]), // the committing stage left this uncommitted
      prepareReissue: async () => ({ allowed: true }),
      stderr: { write: (line) => stderr.push(line) },
      adapters: {
        claude: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
        codex: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
      },
    });
    assert.equal(exit, EXIT_CODES.FAIL_SAFE);
    assert.ok(stderr.some((l) => l.includes(`left new uncommitted work (commit it, or gitignore it if it is build output): ${leftover}`)), 'names the leftover');
  });
}

// --- R1 / INV-8: first-attempt pre-flight -----------------------------------

function preflightLoop({ seed, dirty, mode = 'local', stderr = [] }) {
  const calls = { dispatched: false, dirtyReads: 0 };
  const run = runPhaseLoop({
    repoRoot: '/fixture',
    once: true,
    detectPlanningMode: () => (mode === 'local'
      ? { mode: 'local', planningIgnored: true, ok: true, message: null }
      : { mode: 'committed', planningIgnored: false, ok: true, message: null }),
    readState: () => loopState({ hasContext: false }),
    readHead: () => 'a'.repeat(40),
    readSeedBaseline: () => seed,
    readWorkingTreeDirtyPaths: () => { calls.dirtyReads++; return dirty; },
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => { calls.dispatched = true; return { exitCode: 0, lifecycle: { reaped: true } }; },
      codex: async () => { calls.dispatched = true; return { exitCode: 0, lifecycle: { reaped: true } }; },
    },
  });
  return { run, calls, stderr };
}

test('runPhaseLoop FAIL_SAFEs before dispatch when novel dirt already exists at loop start (INV-8)', async () => {
  const { run, calls, stderr } = preflightLoop({ seed: ['seeded'], dirty: ['seeded', 'src/leftover.ts'] });
  assert.equal(await run, EXIT_CODES.FAIL_SAFE);
  assert.equal(calls.dispatched, false, 'no child is dispatched onto pre-existing novel dirt');
  assert.ok(stderr.some((l) => l.includes('src/leftover.ts')), 'names the novel path');
  assert.ok(!stderr.some((l) => l.includes('seeded')), 'does not name the seed path');
});

test('runPhaseLoop proceeds to dispatch when only seed dirt exists at loop start (INV-8)', async () => {
  const { run, calls } = preflightLoop({ seed: ['seeded'], dirty: ['seeded'] });
  // The stage never advances in this fixture; only that the pre-flight did not block dispatch matters.
  await run;
  assert.equal(calls.dispatched, true, 'seed-only dirt does not trip the pre-flight');
});

test('runPhaseLoop FAIL_SAFEs without dispatching when the loop-start status is unreadable (INV-8)', async () => {
  const { run, calls, stderr } = preflightLoop({ seed: [], dirty: null });
  assert.equal(await run, EXIT_CODES.FAIL_SAFE);
  assert.equal(calls.dispatched, false);
  assert.ok(stderr.some((l) => /Could not read the working-tree status before the first/.test(l)));
});

test('runPhaseLoop pre-flight is inert in committed mode (no working-tree read)', async () => {
  const { run, calls } = preflightLoop({ seed: [], dirty: ['src/leftover.ts'], mode: 'committed' });
  await run;
  assert.equal(calls.dirtyReads, 0, 'committed mode never reads the working tree for the pre-flight');
  assert.equal(calls.dispatched, true, 'committed mode still dispatches');
});

// --- R3: the relay's own .gsd/ runtime writes never trip the novelty guard ---

test('runPhaseLoop tolerates a local advance that dirtied only the relay\'s own .gsd runtime files', async () => {
  const snaps = [
    { state: execState(), head: 'h0' },
    { state: execState({ summarized: true }), head: 'h0' },
  ];
  let idx = 0;
  const stderr = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    once: true,
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: null }),
    readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
    readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
    readSeedBaseline: () => [],
    // .gsd/ is not gitignored: the relay's owner/last-exit/seed files are dirty at start and after the advance.
    readWorkingTreeDirtyPaths: () => ['.gsd/gsd-relay-owner/owner.json', '.gsd/gsd-relay-last-exit.json', '.gsd/gsd-relay-seed-baseline.json'],
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
      codex: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
    },
  });
  assert.equal(exit, EXIT_CODES.COMPLETE);
  assert.ok(!stderr.some((l) => /uncommitted work/.test(l)), 'relay runtime writes are not user work');
});

test('runPhaseLoop still FAIL_SAFEs on a genuine novel path alongside relay .gsd runtime files', async () => {
  const snaps = [
    { state: execState(), head: 'h0' },
    { state: execState({ summarized: true }), head: 'h0' },
  ];
  let idx = 0;
  const stderr = [];
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    once: true,
    detectPlanningMode: () => ({ mode: 'local', planningIgnored: true, ok: true, message: null }),
    readState: () => snaps[Math.min(idx, snaps.length - 1)].state,
    readHead: () => snaps[Math.min(idx++, snaps.length - 1)].head,
    readSeedBaseline: () => [],
    readWorkingTreeDirtyPaths: dirtyAfterPreflight(
      ['.gsd/gsd-relay-owner/owner.json'],
      ['.gsd/gsd-relay-owner/owner.json', '.gsd/other-tool.json', 'src/real-work.ts'],
    ),
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: (line) => stderr.push(line) },
    adapters: {
      claude: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
      codex: async () => ({ exitCode: 0, lifecycle: { reaped: true } }),
    },
  });
  assert.equal(exit, EXIT_CODES.FAIL_SAFE);
  assert.ok(stderr.some((l) => l.includes('.gsd/other-tool.json, src/real-work.ts')), 'names only the genuine novel paths');
  assert.ok(!stderr.some((l) => l.includes('gsd-relay-owner')), 'does not name the relay runtime file');
});

test('runPhaseLoop refuses the blocked combo up front without touching the repo', async () => {
  const stderr = [];
  let readStateCalled = false;
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    detectPlanningMode: () => ({
      mode: 'blocked', planningIgnored: false, ok: false,
      message: 'planning mode=blocked: .planning is tracked but config.json sets commit_docs:false',
    }),
    readState: () => { readStateCalled = true; throw new Error('must not read state when blocked'); },
    readHead: () => { throw new Error('must not read HEAD when blocked'); },
    adapters: {
      claude: async () => { throw new Error('must not dispatch when blocked'); },
      codex: async () => { throw new Error('must not dispatch when blocked'); },
    },
    stderr: { write: (line) => stderr.push(line) },
  });
  assert.equal(exit, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(readStateCalled, false);
  assert.ok(stderr.some((l) => /mode=blocked/.test(l)), 'explains the refusal');
});
