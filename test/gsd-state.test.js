'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readGsdState } = require('../gsd.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.planning'));
  return root;
}

function write(repo, file, contents) {
  const target = path.join(repo, '.planning', file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function writeRoadmap(repo, phases) {
  const checklist = phases.map(({ id, name, checked }) => `- [${checked ? 'x' : ' '}] **Phase ${id}: ${name}**`);
  const details = phases.map(({ id, name, goal = name }) => `### Phase ${id}: ${name}\n\n**Goal:** ${goal}`);
  write(repo, 'ROADMAP.md', `# Roadmap\n\n## Phases\n\n${checklist.join('\n')}\n\n## Phase Details\n\n${details.join('\n\n')}\n`);
}

function writePlan(repo, dir, id, wave = 1) {
  write(repo, `phases/${dir}/${id}-PLAN.md`, `---\nphase: ${dir}\nwave: ${wave}\n---\n\n# Plan ${id}\n`);
}

function writeSummary(repo, dir, id, status = 'complete') {
  write(repo, `phases/${dir}/${id}-SUMMARY.md`, `---\nstatus: ${status}\n---\n\n# Summary\n`);
}

function writeVerification(repo, dir, id, status, extra = '') {
  write(repo, `phases/${dir}/${id}-VERIFICATION.md`, `---\nstatus: ${status}\n${extra}---\n\n# Verification\n`);
}

function planningSnapshot(planningDir, relativeDir = '') {
  const entries = fs.readdirSync(path.join(planningDir, relativeDir)).sort();
  return entries.flatMap((name) => {
    const relativePath = path.join(relativeDir, name);
    const absolutePath = path.join(planningDir, relativePath);
    if (fs.statSync(absolutePath).isDirectory()) {
      return [[relativePath, 'directory'], ...planningSnapshot(planningDir, relativePath)];
    }
    return [[relativePath, fs.readFileSync(absolutePath)]];
  });
}

function observe(repo) {
  const planningDir = path.join(repo, '.planning');
  const before = planningSnapshot(planningDir);
  try {
    return readGsdState(repo);
  } finally {
    assert.deepEqual(planningSnapshot(planningDir), before, 'reading preserves planning paths and bytes');
  }
}

test('reads a completed roadmap phase from the explicit repository', (t) => {
  const repo = fixture(t);
  writeRoadmap(repo, [{ id: '1', name: 'First', checked: true }]);
  write(repo, 'STATE.md', '---\ncurrent_phase: "01"\nstatus: complete\n---\n\n# Project State\n\n**Plan:** 01-01\n');
  writePlan(repo, '01-first', '01-01');
  writeSummary(repo, '01-first', '01-01');
  writeVerification(repo, '01-first', '01', 'passed');

  assert.notEqual(process.cwd(), repo);
  assert.deepEqual(observe(repo), {
    currentPhase: '1',
    currentPlan: '01-01',
    stateStatus: 'complete',
    nextPhase: null,
    phases: [{
      id: '1',
      name: 'First',
      hasContext: false,
      diskStatus: 'complete',
      verificationStatus: 'passed',
      roadmapComplete: true,
      complete: true,
      plans: [{ id: '01-01', wave: 1, hasSummary: true, halted: false }],
      completedPlanCount: 1,
      remainingPlanCount: 0,
    }],
    workRemaining: false,
  });
});

test('keeps adjacent and dotted phase IDs distinct and sorts each phase’s plans', (t) => {
  const repo = fixture(t);
  writeRoadmap(repo, [
    { id: '1', name: 'First', checked: true },
    { id: '10', name: 'Tenth' },
    { id: '1.1', name: 'Follow-up' },
    { id: '11', name: 'No directory' },
    { id: '12', name: 'Empty directory', checked: true },
  ]);
  write(repo, 'STATE.md', '---\ncurrent_phase: "001.001"\nstatus: executing\n---\n\n**Plan:** 01.1-01\n');
  writePlan(repo, '01-first', '01-02');
  writePlan(repo, '01-first', '01-01');
  writeSummary(repo, '01-first', '01-01');
  writeSummary(repo, '01-first', '01-02');
  writeVerification(repo, '01-first', '01', 'passed');
  writePlan(repo, '10-tenth', '10-01');
  write(repo, 'phases/10-tenth/10-CONTEXT.md', '# Tenth phase context\n');
  writePlan(repo, '01.1-follow-up', '01.1-01');
  writeSummary(repo, '01.1-follow-up', '01.1-01');
  writeVerification(repo, '01.1-follow-up', '01.1', 'gaps_found');
  fs.mkdirSync(path.join(repo, '.planning', 'phases', '12-empty'));

  const state = observe(repo);
  assert.deepEqual(state.phases.map(({ id }) => id), ['1', '10', '1.1', '11', '12']);
  assert.deepEqual(state.phases.map(({ plans }) => plans.map(({ id, wave }) => [id, wave])), [
    [['01-01', 1], ['01-02', 1]], [['10-01', 1]], [['01.1-01', 1]], [], [],
  ]);
  assert.deepEqual(state.phases.map(({ verificationStatus }) => verificationStatus), [
    'passed', 'missing', 'gaps_found', null, 'missing',
  ]);
  assert.deepEqual(state.phases.map(({ hasContext }) => hasContext), [false, true, false, false, false]);
  assert.deepEqual(state.phases.map(({ complete }) => complete), [true, false, false, false, false]);
  assert.deepEqual(state.phases.slice(3).map(({ diskStatus, remainingPlanCount }) => [diskStatus, remainingPlanCount]), [
    ['no_directory', 0], ['empty', 0],
  ]);
  assert.equal(state.phases[4].roadmapComplete, true);
  assert.equal(state.currentPhase, '1.1');
  assert.equal(state.currentPlan, '01.1-01');
  assert.equal(state.stateStatus, 'executing');
  assert.equal(state.nextPhase, '10');
  assert.equal(state.workRemaining, true);
});

test('uses matching summaries and distinguishes blocked and halted plans', (t) => {
  const repo = fixture(t);
  writeRoadmap(repo, [{ id: '1', name: 'First', checked: true }]);
  for (const id of ['01-04', '01-03', '01-02', '01-01']) writePlan(repo, '01-first', id);
  writeSummary(repo, '01-first', '01-91');
  writeSummary(repo, '01-first', '01-92');
  writeSummary(repo, '01-first', '01-03', 'blocked');
  writeSummary(repo, '01-first', '01-04', 'halted');
  writeVerification(repo, '01-first', '01', 'passed');

  const state = observe(repo);
  assert.deepEqual(state.phases[0].plans, [
    { id: '01-01', wave: 1, hasSummary: false, halted: false },
    { id: '01-02', wave: 1, hasSummary: false, halted: false },
    { id: '01-03', wave: 1, hasSummary: false, halted: false },
    { id: '01-04', wave: 1, hasSummary: true, halted: true },
  ]);
  assert.equal(state.phases[0].completedPlanCount, 0);
  assert.equal(state.phases[0].remainingPlanCount, 4);
  assert.equal(state.phases[0].complete, false);
  assert.equal(state.currentPhase, null);
  assert.equal(state.nextPhase, '1');
});

test('sees fresh summaries and waits for passing verification and roadmap acceptance', (t) => {
  const repo = fixture(t);
  const phase = { id: '1', name: 'First' };
  writeRoadmap(repo, [phase]);
  writePlan(repo, '01-first', '01-01');

  const before = observe(repo);
  assert.deepEqual(before.phases[0].plans, [{ id: '01-01', wave: 1, hasSummary: false, halted: false }]);
  assert.equal(before.phases[0].remainingPlanCount, 1);

  writeSummary(repo, '01-first', '01-01');
  const summarized = observe(repo);
  assert.deepEqual(summarized.phases[0].plans, [{ id: '01-01', wave: 1, hasSummary: true, halted: false }]);
  assert.equal(summarized.phases[0].completedPlanCount, 1);
  assert.equal(summarized.phases[0].remainingPlanCount, 0);
  assert.equal(summarized.phases[0].verificationStatus, 'missing');
  assert.equal(summarized.workRemaining, true);

  for (const status of ['gaps_found', 'human_needed']) {
    writeVerification(repo, '01-first', '01', status);
    const state = observe(repo);
    assert.equal(state.phases[0].verificationStatus, status);
    assert.equal(state.workRemaining, true);
  }

  writeVerification(repo, '01-first', '01', 'passed', 'covered_files:\n  - .planning/phases/01-first/01-01-PLAN.md\ncovered_digest: "v4:sha256:deadbeef"\n');
  const stale = observe(repo);
  assert.equal(stale.phases[0].verificationStatus, 'stale');
  assert.equal(stale.workRemaining, true);

  writeVerification(repo, '01-first', '01', 'passed');
  const verified = observe(repo);
  assert.equal(verified.phases[0].verificationStatus, 'passed');
  assert.equal(verified.phases[0].roadmapComplete, false);
  assert.equal(verified.workRemaining, true);

  writeRoadmap(repo, [{ ...phase, checked: true }]);
  const accepted = observe(repo);
  assert.equal(accepted.phases[0].complete, true);
  assert.equal(accepted.nextPhase, null);
  assert.equal(accepted.workRemaining, false);
});

test('names the missing roadmap in the diagnostic', (t) => {
  assert.throws(() => observe(fixture(t)), /\.planning[/\\]ROADMAP\.md/);
});

test('rejects a roadmap without phases', (t) => {
  const repo = fixture(t);
  writeRoadmap(repo, []);
  assert.throws(() => observe(repo), /no phases.*ROADMAP\.md/i);
});

test('rejects ambiguous phase directories', (t) => {
  const repo = fixture(t);
  writeRoadmap(repo, [{ id: '1', name: 'First' }]);
  fs.mkdirSync(path.join(repo, '.planning', 'phases', '01-first'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.planning', 'phases', '01-duplicate'));
  assert.throws(() => observe(repo), /ambiguous.*phase/i);
});

test('rejects non-integer wave evidence from the public plan index', (t) => {
  const repo = fixture(t);
  writeRoadmap(repo, [{ id: '1', name: 'First' }]);
  writePlan(repo, '01-first', '01-01');
  const fakeTools = path.join(repo, 'fake-gsd-tools.cjs');
  fs.writeFileSync(fakeTools, `
const responses = {
  'roadmap.analyze': { phases: [{ number: '1', name: 'First', disk_status: 'planned', has_context: true, roadmap_complete: false, plan_count: 1 }] },
  'planning.inspect': { schema_version: 1, active: { phase: { value: null }, plan: { value: null }, status: { value: null } }, phases: [{ phase_id: '1', plan_count: 1, plans: [{ id: '01-01', superseded: false }], complete: false, verification: { status: 'missing' } }] },
  'phase-plan-index': { phase: '1', plans: [{ id: '01-01', wave: '1', has_summary: false, halted: false }] },
};
process.stdout.write(JSON.stringify(responses[process.argv[3]]));
`);

  assert.throws(() => readGsdState(repo, { gsdToolsPath: fakeTools }), /invalid plan row/);
});

test('reads GSD’s file spill for a large public query response', (t) => {
  const repo = fixture(t);
  const goal = 'An extended milestone description. '.repeat(80);
  const phases = Array.from({ length: 24 }, (_, index) => ({
    id: String(index + 1), name: `Phase ${index + 1}`, goal,
  }));
  writeRoadmap(repo, phases);
  assert.deepEqual(observe(repo).phases.map(({ id }) => id), phases.map(({ id }) => id));
});
