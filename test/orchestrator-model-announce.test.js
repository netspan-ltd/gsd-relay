'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  EXIT_CODES, runPhaseLoop,
  agentForStage, resolveStageModel, announceResolvedModel,
} = require('../orchestrator.js');

// --- agentForStage ----------------------------------------------------------

test('agentForStage maps each work stage to its primary GSD agent', () => {
  assert.equal(agentForStage('plan'), 'gsd-planner');
  assert.equal(agentForStage('execute'), 'gsd-executor');
  assert.equal(agentForStage('verify'), 'gsd-verifier');
  assert.equal(agentForStage('autonomous'), 'gsd-executor');
  assert.equal(agentForStage('discuss'), 'gsd-discuss-phase');
  assert.equal(agentForStage('needs-human'), null);
  assert.equal(agentForStage('complete'), null);
  assert.equal(agentForStage('nope'), null);
});

// --- announceResolvedModel --------------------------------------------------

function capture() {
  const lines = [];
  return { log: (line) => lines.push(line), lines };
}

test('announceResolvedModel prints the resolved tier for a real stage', () => {
  const sink = capture();
  const seen = [];
  announceResolvedModel(
    { stage: 'execute', command: 'execute-phase', repoRoot: '/repo' },
    'codex',
    {
      resolve: (repoRoot, runtime, agent) => {
        seen.push([repoRoot, runtime, agent]);
        return { model: 'gpt-6.1-terra', effort: 'high', tier: 'sonnet' };
      },
      log: sink.log,
    },
  );
  assert.deepEqual(seen, [['/repo', 'codex', 'gsd-executor']]);
  assert.deepEqual(sink.lines, [
    '[relay] stage=execute runtime=codex agent=gsd-executor model=gpt-6.1-terra effort=high tier=sonnet',
  ]);
});

test('announceResolvedModel skips descriptors with no runtime or command', () => {
  for (const [attempt, runtime] of [
    [{ stage: 'needs-human', command: null, repoRoot: '/repo' }, null],
    [{ stage: 'execute', command: null, repoRoot: '/repo' }, 'codex'],
    [{ stage: 'complete', command: 'x', repoRoot: '/repo' }, null],
  ]) {
    const sink = capture();
    let called = false;
    announceResolvedModel(attempt, runtime, {
      resolve: () => { called = true; return {}; },
      log: sink.log,
    });
    assert.equal(called, false);
    assert.deepEqual(sink.lines, []);
  }
});

test('announceResolvedModel ignores an unknown stage', () => {
  const sink = capture();
  let called = false;
  announceResolvedModel(
    { stage: 'mystery', command: 'go', repoRoot: '/repo' },
    'codex',
    { resolve: () => { called = true; return {}; }, log: sink.log },
  );
  assert.equal(called, false);
  assert.deepEqual(sink.lines, []);
});

test('announceResolvedModel degrades to a visible note and never throws when resolve fails', () => {
  const sink = capture();
  assert.doesNotThrow(() => announceResolvedModel(
    { stage: 'plan', command: 'plan-phase', repoRoot: '/repo' },
    'claude',
    { resolve: () => { throw new Error('boom\nsecond line'); }, log: sink.log },
  ));
  assert.equal(sink.lines.length, 1);
  assert.match(
    sink.lines[0],
    /^\[relay\] stage=plan runtime=claude agent=gsd-planner model=unknown \(resolve-model unavailable: boom\)$/,
  );
});

// --- resolveStageModel ------------------------------------------------------

test('resolveStageModel queries resolve-model under the stage runtime and parses the tier', () => {
  const calls = [];
  const out = { model: 'gpt-6.1-terra', profile: 'adaptive', effort: 'high', tier: 'sonnet' };
  const result = resolveStageModel('/repo', 'codex', 'gsd-executor', {
    findTools: () => '/tools/gsd-tools.cjs',
    env: { PATH: '/bin' },
    run: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: `noise\n${JSON.stringify(out)}\n`, stderr: '' };
    },
  });
  assert.deepEqual(result, { model: 'gpt-6.1-terra', effort: 'high', tier: 'sonnet' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'node');
  assert.deepEqual(calls[0].args, [
    '/tools/gsd-tools.cjs', 'query', 'resolve-model', 'gsd-executor', '--cwd', '/repo',
  ]);
  assert.equal(calls[0].opts.cwd, '/repo');
  assert.equal(calls[0].opts.env.GSD_RUNTIME, 'codex');
  assert.equal(calls[0].opts.env.PATH, '/bin');
});

test('resolveStageModel throws when tools are missing, the query fails, or output is not JSON', () => {
  assert.throws(
    () => resolveStageModel('/repo', 'codex', 'gsd-executor', { findTools: () => null }),
    /not found/,
  );
  assert.throws(
    () => resolveStageModel('/repo', 'codex', 'gsd-executor', {
      findTools: () => '/t.cjs', run: () => ({ status: 3, stdout: '', stderr: 'nope' }),
    }),
    /exited 3/,
  );
  assert.throws(
    () => resolveStageModel('/repo', 'codex', 'gsd-executor', {
      findTools: () => '/t.cjs', run: () => ({ status: 0, stdout: 'not json', stderr: '' }),
    }),
    /no JSON/,
  );
  assert.throws(
    () => resolveStageModel('/repo', 'codex', 'gsd-executor', {
      findTools: () => '/t.cjs', run: () => ({ error: new Error('spawn fail') }),
    }),
    /spawn fail/,
  );
});

// --- runPhaseLoop integration ----------------------------------------------

function activeState({ plans = [], hasContext = true, verificationStatus = 'missing', roadmapComplete = false } = {}) {
  const complete = roadmapComplete && verificationStatus === 'passed' &&
    plans.length > 0 && plans.every((p) => p.hasSummary && !p.halted);
  const phase = Object.freeze({
    id: '6', hasContext, plans: Object.freeze(plans.map(Object.freeze)), verificationStatus, roadmapComplete, complete,
  });
  return Object.freeze({ workRemaining: !complete, nextPhase: complete ? null : '6', phases: Object.freeze([phase]) });
}

test('runPhaseLoop announces before dispatching, using the runtime actually selected', async () => {
  const planned = activeState({ plans: [{ id: '06-01', wave: 1, hasSummary: false, halted: false }] });
  let captured = null;
  const exit = await runPhaseLoop({
    repoRoot: '/fixture',
    readState: () => planned,
    readHead: () => 'a'.repeat(40),
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write() {} },
    announceModel: (attempt, runtime) => {
      captured = { stage: attempt.stage, repoRoot: attempt.repoRoot, runtime };
      throw new Error('halt-after-announce');
    },
    adapters: {
      claude: async () => { throw new Error('must not dispatch before announce'); },
      codex: async () => { throw new Error('must not dispatch before announce'); },
    },
  });
  assert.equal(exit, EXIT_CODES.FAIL_SAFE);
  assert.deepEqual(captured, { stage: 'execute', repoRoot: '/fixture', runtime: 'codex' });
});
