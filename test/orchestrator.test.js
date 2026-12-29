'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  EXIT_CODES, OUTCOMES,
  classifyAttemptOutcome, selectNextStep, runPhaseLoop,
} = require('../orchestrator.js');

function activeState({ plans = [], hasContext = true, verificationStatus = 'missing', roadmapComplete = false } = {}) {
  const complete = roadmapComplete && verificationStatus === 'passed' &&
    plans.length > 0 && plans.every((plan) => plan.hasSummary && !plan.halted);
  const phase = Object.freeze({
    id: '6', hasContext, plans: Object.freeze(plans.map(Object.freeze)), verificationStatus, roadmapComplete, complete,
  });
  return Object.freeze({
    workRemaining: !complete,
    nextPhase: complete ? null : '6',
    phases: Object.freeze([phase]),
  });
}

function noContextState() {
  return activeState({ hasContext: false, verificationStatus: null });
}

function plan(id, wave, hasSummary = false) {
  return { id, wave, hasSummary, halted: false };
}

const first = plan('06-01', 1);
const second = plan('06-02', 2);
const summarized = { ...first, hasSummary: true };
const secondSummary = { ...second, hasSummary: true };
const planned = activeState({ plans: [first, second] });
const waveOneDone = activeState({ plans: [summarized, second] });
const executed = activeState({ plans: [summarized, secondSummary] });
const completed = activeState({ plans: [summarized, secondSummary], verificationStatus: 'passed', roadmapComplete: true });
const lifecycle = Object.freeze({ reaped: true, error: null });
const ok = Object.freeze({ exitCode: 0, limit: null, lifecycle });
const limited = Object.freeze({ ...ok, limit: { source: 'test' } });
const crashed = Object.freeze({ ...ok, exitCode: 2 });

function outcome(before, after, evidence = ok) {
  return classifyAttemptOutcome({
    before: { state: before, head: 'before' },
    after: { state: after, head: before === after ? 'before' : 'after' },
    step: selectNextStep(before),
    evidence,
  });
}

function offline(snapshots, attempts, options = {}) {
  const { repoRoot = '/fixture' } = options;
  const events = [];
  const calls = [];
  const messages = [];
  let reads = 0;
  const run = runPhaseLoop({
    repoRoot,
    readState: (cwd) => {
      assert.equal(cwd, repoRoot);
      assert.equal(reads, calls.length);
      events.push(`state-${reads}`);
      return snapshots[reads].state;
    },
    readHead: (cwd) => {
      assert.equal(cwd, repoRoot);
      events.push(`head-${reads}`);
      return snapshots[reads++].head;
    },
    adapters: Object.fromEntries(['claude', 'codex'].map((runtime) => [runtime, async (descriptor) => {
      assert.equal(reads, calls.length + 1);
      const index = calls.length;
      calls.push({ runtime, descriptor });
      events.push(`${runtime}:${descriptor.stage}`);
      assert.ok(Object.isFrozen(descriptor));
      assert.equal(descriptor.repoRoot, repoRoot);
      assert.ok(index < attempts.length, 'unexpected runtime attempt');
      return typeof attempts[index] === 'function' ? attempts[index]() : attempts[index];
    }])),
    stderr: { write: (message) => messages.push(message) },
    prepareReissue: async () => { events.push('boundary'); return { allowed: true }; },
    ...options,
  });
  return { run, events, calls, messages, get reads() { return reads; } };
}

function progress(...states) {
  return states.map((state, index) => ({ state, head: `commit-${index}` }));
}

test('selects a bounded Claude discuss descriptor from public no-context evidence', () => {
  const descriptor = selectNextStep(noContextState());

  assert.equal(descriptor.stage, 'discuss');
  assert.equal(descriptor.runtime, 'claude');
  assert.equal(descriptor.command, 'discuss-phase');
  assert.equal(descriptor.args, '6 --auto');
  assert.match(descriptor.instructions, /CONTEXT\.md/);
  assert.match(descriptor.instructions, /auto_advance/);
  assert.match(descriptor.instructions, /Never invoke plan-phase/);
});

test('awaits a single writer before reading fresh state and HEAD', async () => {
  let settle;
  const adapterPending = new Promise((resolve) => { settle = resolve; });
  const fixture = offline(progress(noContextState(), activeState()), [() => adapterPending], { once: true });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.events, ['state-0', 'head-0', 'claude:discuss']);
  settle(ok);
  assert.equal(await fixture.run, EXIT_CODES.COMPLETE);
  assert.deepEqual(fixture.events, ['state-0', 'head-0', 'claude:discuss', 'state-1', 'head-1']);
});

test('exit 0 with no dispatch when public state has no work', async () => {
  const fixture = offline(progress(completed), []);
  assert.equal(await fixture.run, EXIT_CODES.COMPLETE);
  assert.equal(fixture.calls.length, 0);
});

test('selects every normal stage from validated public evidence', () => {
  const plan = selectNextStep(activeState());
  assert.deepEqual({ stage: plan.stage, runtime: plan.runtime, command: plan.command, args: plan.args }, {
    stage: 'plan', runtime: 'claude', command: 'plan-phase', args: '6 --auto --skip-research',
  });
  assert.match(plan.instructions, /before the native auto_advance step/);
  assert.match(plan.instructions, /Never invoke execute-phase/);

  const execute = selectNextStep(activeState({ plans: [
    { id: '06-02', wave: 2, hasSummary: false, halted: false },
    { id: '06-01', wave: 1, hasSummary: false, halted: false },
  ] }));
  assert.deepEqual({ stage: execute.stage, runtime: execute.runtime, command: execute.command, args: execute.args, wave: execute.wave }, {
    stage: 'execute', runtime: 'codex', command: 'execute-phase', args: '6 --auto --wave 1 --no-transition', wave: 1,
  });
  assert.match(execute.instructions, /filtered wave 1/);

  for (const verificationStatus of ['missing', 'stale']) {
    const verify = selectNextStep(activeState({
      plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: false }], verificationStatus,
    }));
    assert.deepEqual({ stage: verify.stage, runtime: verify.runtime, command: verify.command, args: verify.args }, {
      stage: 'verify', runtime: 'claude', command: 'execute-phase', args: '6 --auto --no-transition',
    });
    assert.match(verify.instructions, /internal verifier/);
    assert.match(verify.instructions, /before transition/);
  }
});

test('exit 0 after the full normal loop, including two waves and roadmap acceptance', async () => {
  const passed = activeState({ plans: [summarized, secondSummary], verificationStatus: 'passed' });
  const fixture = offline(
    progress(noContextState(), activeState(), planned, waveOneDone, executed, passed, completed),
    [ok, ok, ok, ok, ok, ok],
  );

  assert.equal(await fixture.run, EXIT_CODES.COMPLETE);
  assert.deepEqual(fixture.calls.map(({ runtime, descriptor: { stage, wave } }) => [runtime, stage, wave]), [
    ['claude', 'discuss', null], ['claude', 'plan', null], ['codex', 'execute', 1],
    ['codex', 'execute', 2], ['claude', 'verify', null], ['claude', 'verify', null],
  ]);
  assert.equal(fixture.reads, 7);
  assert.deepEqual(fixture.messages, []);
});

test('quota stops before any successor on either provider, even with progress or once mode', async () => {
  for (const [before, after, runtime] of [
    [noContextState(), activeState(), 'claude'],
    [planned, waveOneDone, 'codex'],
    [executed, completed, 'claude'],
  ]) {
    for (const once of [true, false]) {
      for (const observed of [before, after]) {
        const f = offline(observed === before ? [progress(before)[0], progress(before)[0]] : progress(before, observed), [limited], { once });
        assert.equal(await f.run, EXIT_CODES.NEEDS_HUMAN);
        assert.deepEqual(f.calls.map(call => call.runtime), [runtime]);
        assert.ok(f.events.includes('boundary'));
        assert.match(f.messages.join(''), /Automatic handover is disabled/);
      }
    }
  }
});

test('a refused resume boundary blocks each reissue reason without a second adapter call', async () => {
  for (const reason of ['root-mismatch', 'dirty-working-tree', 'residual-agent-worktree']) {
    const [initial] = progress(planned);
    const fixture = offline([initial, initial], [limited], {
      prepareReissue: async () => ({ allowed: false, reason }),
    });
    assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN, reason);
    assert.equal(fixture.calls.length, 1, reason);
    assert.match(fixture.messages.join(''), /Resume boundary refused/);
    assert.match(fixture.messages.join(''), new RegExp(reason));
  }
});

test('exit 3 for clean refusal without progress; text cannot trigger failover', async () => {
  const [initial] = progress(planned);
  const fixture = offline([initial, initial, initial], [{ ...ok, stderr: 'usage limit' }, ok]);

  assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
  assert.deepEqual(fixture.calls.map(({ runtime }) => runtime), ['codex']);
  assert.match(fixture.messages.join(''), /execute phase 6.*without|execute phase 6.*did not complete/);
});

test('a no-progress halt reports the GSD checkpoint and a bounded runtime excerpt', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'STATE.md'), [
    '---', 'status: planning',
    'stopped_at: "Phase 1 planning verified. Execution awaits D-08 owner release."',
    '---', '', 'blocked_on: unrelated text in the Markdown body',
  ].join('\r\n'));
  const [initial] = progress(planned);
  const reports = [];
  const result = { result: `old text ${'x'.repeat(1800)}\n\x1b[31mDesign reference budgetplanung is missing.\x1b[0m` };
  const fixture = offline([initial, initial, initial], [{ ...ok, result }], {
    repoRoot: root, onReason: (reason) => reports.push(reason),
  });
  assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(reports.length, 1);
  assert.equal(fixture.messages.join(''), `${reports[0]}\n`);
  assert.match(reports[0], /GSD STATE\.md: Phase 1 planning verified\. Execution awaits D-08 owner release\./);
  assert.match(reports[0], /codex reported: .*Design reference budgetplanung is missing\./);
  assert.doesNotMatch(reports[0], /unrelated text|old text|\x1b/);
  assert.ok(reports[0].length < 1500);
});

test('exit 3 when an attempt cannot prove its process tree was reaped', async () => {
  for (const evidence of [
    { exitCode: 2 },
    { ...crashed, lifecycle: { reaped: false } },
    { ...limited, lifecycle: { reaped: false, error: new Error('reap failed') } },
    () => { throw new Error('adapter rejected'); },
  ]) {
    const [initial] = progress(planned);
    const fixture = offline([initial, initial], [evidence]);

    assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.reads, typeof evidence === 'function' || evidence.lifecycle?.reaped === false ? 1 : 2);
    assert.match(fixture.messages.join(''), /process tree could not be confirmed reaped/);
  }
});

test('handles an adapter rejection without exposing its message', async () => {
  const [initial] = progress(planned);
  const fixture = offline([initial, initial], [() => { throw new Error('private adapter failure'); }]);

  assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
  assert.doesNotMatch(fixture.messages.join(''), /private adapter failure/);
  assert.match(fixture.messages.join(''), /could not be confirmed reaped/);
  assert.equal(fixture.calls.length, 1);
});

test('classifies an invalid public-state delta before trusting child evidence', () => {
  const result = outcome(planned, executed, limited);
  assert.equal(result.outcome, OUTCOMES.CRASHED);
  assert.equal(result.invalid, true);
});

test('classifies every valid attempt outcome from public state before child prose', () => {
  const rows = [
    ['ADVANCED', planned, waveOneDone, ok, { reason: 'committed-stage-progress' }],
    ['COMPLETE', executed, completed, ok, { reason: 'selected-phase-complete' }],
    ['LIMIT', planned, waveOneDone, limited, { reason: 'subscription-limit' }],
    ['LIMIT', planned, planned, limited, { reason: 'subscription-limit' }],
    ['BLOCKED', planned, planned, { ...ok, result: { result: 'blocked awaiting review' } }, {
      reason: 'gsd-gate-or-refusal', hard: false,
    }],
    ['CRASHED', planned, planned, { exitCode: 2, limit: null }, { reason: 'unverified-child-completion' }],
  ];

  for (const [name, before, after, evidence, expected] of rows) {
    const result = outcome(before, after, evidence);
    assert.equal(result.outcome, OUTCOMES[name], name);
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, result[key]])), expected, name);
  }
});

test('keeps structured limits and hard resume refusals separate from clean zero exits', () => {
  const misleadingSuccess = outcome(planned, planned, { ...ok, result: { result: 'success' } });
  assert.deepEqual(misleadingSuccess, {
    outcome: OUTCOMES.BLOCKED, reason: 'clean-no-progress', hard: false,
  });

  const hardRefusal = outcome(planned, planned, {
    ...ok, result: { result: 'SAFE-RESUME GATE: production commits lack a summary' },
  });
  assert.deepEqual(hardRefusal, {
    outcome: OUTCOMES.BLOCKED, reason: 'safe-resume-or-worktree-refusal', hard: true,
  });
});

test('a reaped crash, ambiguous quota hint or timeout stops without reissuing after boundary checks', async () => {
  const [start] = progress(planned);
  for (const failure of [
    { ...ok, exitCode: 1 }, { ...ok, quotaHint: true }, { ...ok, timedOut: true },
  ]) {
    const f = offline([start, start], [failure]);
    assert.equal(await f.run, EXIT_CODES.FAIL_SAFE);
    assert.equal(f.calls.length, 1);
    assert.ok(f.events.includes('boundary'));
  }
});

test('anchored GSD refusals stop immediately without alternate-runtime ping-pong', async () => {
  const [initial] = progress(planned);
  for (const evidence of [
    { ...limited, stderr: 'SAFE-RESUME GATE: ambiguous resume\n' },
    { ...crashed, stderr: "FATAL: orchestrator cwd is inside an agent worktree (branch 'agent/test')\n" },
    { ...crashed, result: { error: 'Executor exited with code 42' } },
    { ...crashed, exitCode: 42 },
  ]) {
    const fixture = offline([initial, initial], [evidence]);
    assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
    assert.equal(fixture.calls.length, 1);
  }
  const mention = { ...ok, stdout: 'SAFE-RESUME GATE:', result: { result: 'I checked the worktree and safe resume.' } };
  const fixture = offline([initial, initial, initial], [mention, ok]);
  assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(fixture.calls.length, 1);
});

test('a quota outcome cannot mask a crash or be used to continue after recovery', async () => {
  const [start] = progress(planned);
  const f = offline([start, start], [{ ...limited, signal: 'SIGTERM' }]);
  assert.equal(await f.run, EXIT_CODES.FAIL_SAFE);
  assert.equal(f.calls.length, 1);
});

test('exit 5 for uncommitted, unrelated, or out-of-stage progress', async () => {
  const phase7 = activeState().phases[0];
  const withPhase7 = (state, hasContext) => ({ ...state, phases: [...state.phases, { ...phase7, id: '7', hasContext }] });
  const cases = [
    ['state without a commit', noContextState(), activeState(), 'commit-0'],
    ['commit without state', planned, planned],
    ['discuss overshoot', noContextState(), planned],
    ['plan overshoot', activeState(), waveOneDone],
    ['plan deletion', planned, activeState({ plans: [summarized] })],
    ['plan replacement', planned, activeState({ plans: [summarized, plan('06-03', 2)] })],
    ['wave reassignment', planned, activeState({ plans: [summarized, plan('06-02', 1)] })],
    ['execute overshoot', planned, executed],
    ['execute verification', waveOneDone, completed],
    ['verify additions', executed, activeState({ plans: [summarized, secondSummary, plan('06-03', 3, true)] })],
    ['cross-phase context', withPhase7(noContextState(), false), withPhase7(activeState(), true)],
    ['skipped active phase', executed, { ...completed, nextPhase: '7', workRemaining: true }],
  ];
  for (const [label, before, after, head = 'commit-1'] of cases) {
    const fixture = offline([{ state: before, head: 'commit-0' }, { state: after, head }], [ok]);
    assert.equal(await fixture.run, EXIT_CODES.FAIL_SAFE, label);
    assert.equal(fixture.calls.length, 1, label);
  }
});

test('verify-only runs one Claude logical verifier when ready, including phases without CONTEXT.md', async () => {
  for (const status of ['missing', 'stale', 'passed']) {
    const ready = activeState({ plans: [summarized, secondSummary], verificationStatus: status, hasContext: false });
    const done = activeState({
      plans: [summarized, secondSummary], verificationStatus: 'passed', roadmapComplete: true, hasContext: false,
    });
    const fixture = offline(progress(ready, done), [ok], { verifyOnly: true });
    assert.equal(await fixture.run, EXIT_CODES.COMPLETE);
    assert.deepEqual(fixture.calls.map(({ runtime, descriptor }) => [
      runtime, descriptor.stage, descriptor.command, descriptor.args,
    ]), [['claude', 'verify', 'execute-phase', '6 --auto --no-transition']]);
  }
  const passed = activeState({ plans: [summarized, secondSummary], verificationStatus: 'passed' });
  const acceptedOneStage = offline(progress(executed, passed), [ok], { verifyOnly: true });
  assert.equal(await acceptedOneStage.run, EXIT_CODES.COMPLETE);
  assert.equal(acceptedOneStage.calls.length, 1);

  for (const state of [noContextState(), activeState(), planned, completed]) {
    const fixture = offline(progress(state), [], { verifyOnly: true });
    assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
    assert.equal(fixture.calls.length, 0);
  }
});

test('a committed verifier request for human approval still stops with exit 3 in one-step mode', async () => {
  const needsReview = activeState({ plans: [summarized, secondSummary], verificationStatus: 'human_needed' });
  const fixture = offline(progress(executed, needsReview), [ok], { once: true });
  assert.equal(await fixture.run, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(fixture.calls.length, 1);
});

test('routes halted, human-needed, and verification-only mismatches to human review', () => {
  for (const state of [
    activeState({ plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: true }] }),
    activeState({ plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: false }], verificationStatus: 'gaps_found' }),
    activeState({ plans: [{ id: '06-01', wave: 1, hasSummary: false, halted: false }] }),
  ]) {
    assert.equal(selectNextStep(state, { verifyOnly: true }).stage, 'needs-human');
  }

  const verifyOnly = selectNextStep(activeState({
    plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: false }], verificationStatus: 'passed', roadmapComplete: false,
  }), { verifyOnly: true });
  assert.equal(verifyOnly.stage, 'verify');
  assert.equal(selectNextStep(activeState({
    plans: [{ id: '06-01', wave: 1, hasSummary: true, halted: false }], verificationStatus: 'human_needed',
  })).stage, 'needs-human');
  assert.equal(selectNextStep({
    ...activeState({ plans: [{ id: '06-01', wave: 1, hasSummary: false, halted: false }] }), stateStatus: 'blocked',
  }).stage, 'needs-human');
  assert.throws(() => selectNextStep(activeState({
    plans: [{ id: '06-01', wave: '1', hasSummary: false, halted: false }],
  })), /invalid plan evidence/);
});


test('cancellation takes precedence over quota evidence without reissue', async () => {
  const controller = new AbortController();
  let metadata;
  const result = offline([{ state: noContextState(), head: 'a' }], [() => {
    controller.abort();
    return limited;
  }], { signal: controller.signal, onStop: (value) => { metadata = value; } });
  assert.equal(await result.run, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(metadata.cause, 'cancelled');
  assert.equal(result.calls.length, 1);
});

test('structured verification permission denial stops before failover', async () => {
  let metadata;
  const result = offline([{ state: executed, head: 'a' }], [{ ...limited, permissionDenials: 1 }], {
    onStop: (value) => { metadata = value; },
  });
  assert.equal(await result.run, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(metadata.cause, 'permission-denied');
  assert.equal(result.calls.length, 1);
});

test('a published verification gap remains actionable when Claude also reports a tool denial', async () => {
  let metadata;
  const gap = { ...executed, phases: executed.phases.map((phase) => ({ ...phase, verificationStatus: 'gaps_found' })) };
  const result = offline([{ state: executed, head: 'a' }, { state: gap, head: 'a' }], [{ ...limited, permissionDenials: 1 }], {
    onStop: (value) => { metadata = value; },
  });
  assert.equal(await result.run, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(metadata.cause, 'verification-gap');
  assert.equal(result.calls.length, 1);
});


test('stage timeout interrupts an attempt and prevents quota fallback', async () => {
  let metadata;
  let attempts = 0;
  const code = await runPhaseLoop({
    repoRoot: '/fixture', sourceEnv: { GSD_RELAY_STAGE_TIMEOUT_MS: '5' },
    readState: () => noContextState(), readHead: () => 'a',
    adapters: { claude: (_step, { signal }) => new Promise((resolve) => {
      attempts++;
      signal.addEventListener('abort', () => resolve(limited), { once: true });
    }) },
    onStop: (value) => { metadata = value; }, stderr: { write() {} },
  });
  assert.equal(code, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(metadata.cause, 'timeout');
  assert.equal(attempts, 1);
});

test('an elapsed dispatch deadline prevents an adapter launch after synchronous model resolution', async () => {
  let metadata;
  const code = await runPhaseLoop({
    repoRoot: '/fixture', sourceEnv: { GSD_RELAY_STAGE_TIMEOUT_MS: '2' },
    readState: () => noContextState(), readHead: () => 'a',
    announceModel: () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15),
    adapters: { claude: () => assert.fail('Expired dispatch must not launch') },
    onStop: (value) => { metadata = value; }, stderr: { write() {} },
  });
  assert.equal(code, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(metadata.cause, 'timeout');
});
