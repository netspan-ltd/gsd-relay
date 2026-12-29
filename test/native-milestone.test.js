'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { digest } = require('../review-wave.js');
const { nativeStage, initializeNativeBudget, reserveNativeSlot, nativeReviewReceipt } = require('../native-milestone.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-native-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stateFixture(wave) {
  const plans = [1, 2, 3].map((number) => ({ id: '01-0' + number, wave: number, halted: false, hasSummary: number < wave }));
  const state = { currentPhase: '01', stateStatus: 'executing', workRemaining: true, nextPhase: '1', phases: [
    { id: '1', hasContext: true, roadmapComplete: false, verificationStatus: null, plans },
  ] };
  const index = { phase: '01', has_checkpoints: false, ready_plans: ['01-0' + wave], plans: plans.map((plan) => ({
    id: plan.id, wave: plan.wave, halted: false, has_summary: plan.hasSummary,
    autonomous: true, gap_closure: false, blocked_by: [], ready: plan.wave === wave,
    depends_on: plan.wave === 1 ? [] : ['01-0' + (plan.wave - 1)],
  })) };
  return { state, index, readState: () => state, readIndex: () => index };
}

test('native milestone chooses a bounded planned wave and refuses the final or ambiguous wave', () => {
  for (const wave of [1, 2]) {
    const proof = stateFixture(wave);
    const step = nativeStage('/fixture', 'execute-' + wave, proof);
    assert.equal(step.runtime, 'codex');
    assert.equal(step.args, '1 --wave ' + wave);
    proof.index.has_checkpoints = true;
    assert.throws(() => nativeStage('/fixture', 'execute-' + wave, proof), /checkpoint/);
  }
  assert.throws(() => nativeStage('/fixture', 'execute-3', stateFixture(3)), /cannot execute/);
  assert.throws(() => nativeStage('/fixture', 'execute-2', stateFixture(1)), /authorised wave/);
  const ambiguous = stateFixture(1);
  ambiguous.index.warnings = ['declared wave mismatch'];
  assert.throws(() => nativeStage('/fixture', 'execute-1', ambiguous), /inconclusive/);
});

test('native planning removes the auto-chain argument and respects actual project chain state', (t) => {
  const root = setup(t);
  fs.mkdirSync(path.join(root, '.planning'));
  const config = path.join(root, '.planning/config.json');
  const proof = stateFixture(1);
  proof.state.phases[0].plans = [];
  fs.writeFileSync(config, '{"commit_docs":false,"workflow":{"auto_advance":false}}');
  assert.equal(nativeStage(root, 'plan', proof).args, '1 --skip-research --no-tracer');
  fs.writeFileSync(config, '{"commit_docs":false,"workflow":{"auto_advance":false,"_auto_chain_active":true}}');
  assert.throws(() => nativeStage(root, 'plan', proof), /unchained/);
});

test('dispatch reservations never replay and require private prerequisite artifacts', (t) => {
  const root = setup(t);
  const base = 'c'.repeat(40);
  const budget = initializeNativeBudget(root, base);
  const reservation = reserveNativeSlot(root, 'plan');
  assert.match(reservation, /^[a-f0-9]{64}$/);
  assert.throws(() => reserveNativeSlot(root, 'plan'), { code: 'EEXIST' });
  assert.throws(() => reserveNativeSlot(root, 'execute-3'), /budget/);
  assert.throws(() => reserveNativeSlot(root, 'execute-2'), /prerequisite/);
  const evidence = { schema: 1, kind: 'native', stage: 'plan', verified: true, run: budget.run, base, reservation };
  const record = JSON.stringify(evidence);
  const refs = [{ stage: 'plan', id: digest(record) }];
  assert.throws(() => reserveNativeSlot(root, 'execute-1', refs), /missing/);
  const copied = JSON.stringify({ ...evidence, run: initializeNativeBudget(setup(t), base).run });
  fs.writeFileSync(path.join(root, 'plan-verified.json'), copied);
  assert.throws(() => reserveNativeSlot(root, 'execute-1', [{ stage: 'plan', id: digest(copied) }]), /stale/);
  fs.writeFileSync(path.join(root, 'plan-verified.json'), record);
  assert.match(reserveNativeSlot(root, 'execute-1', refs), /^[a-f0-9]{64}$/);
  assert.throws(() => reserveNativeSlot(root, 'execute-1', refs), { code: 'EEXIST' });
});

test('wave two requires a passing review and acceptance of the exact implementation', (t) => {
  for (const variant of ['accepted', 'wrong-snapshot', 'rejected']) {
    const root = setup(t);
    const base = 'c'.repeat(40);
    const budget = initializeNativeBudget(root, base);
    const write = (stage, reservation, extra = {}) => {
      const record = JSON.stringify({ schema: 1, kind: 'native', stage, verified: true, run: budget.run, base, reservation, ...extra });
      fs.writeFileSync(path.join(root, stage + '-verified.json'), record);
      return { stage, id: digest(record) };
    };
    const plan = write('plan', reserveNativeSlot(root, 'plan'));
    const snapshot = digest('implemented tree');
    const implemented = write('execute-1', reserveNativeSlot(root, 'execute-1', [plan]), { snapshot });
    const reservation = reserveNativeSlot(root, 'review-1', [implemented]);
    const claimed = variant === 'wrong-snapshot' ? digest('other tree') : snapshot;
    const review = write('review-1', reservation, { kind: 'native-claude', runtime: 'claude', model: 'claude-sonnet-4-6',
      effort: 'low', session: '00000000-0000-4000-8000-000000000042', snapshot: claimed,
      verdict: variant === 'rejected' ? 'CHANGES_REQUIRED' : 'PASS' });
    const accepted = write('accepted-1', reservation, { snapshot: claimed, review: review.id });
    if (variant === 'accepted') assert.match(reserveNativeSlot(root, 'execute-2', [review, accepted]), /^[a-f0-9]{64}$/);
    else assert.throws(() => reserveNativeSlot(root, 'execute-2', [review, accepted]), /exact completed implementation/);
  }
});

test('native review result binds a fresh session, exact evidence and a tool-free turn', () => {
  const author = '00000000-0000-4000-8000-000000000041';
  const cold = '00000000-0000-4000-8000-000000000042';
  const packet = Object.fromEntries(['snapshot', 'tests', 'requirements', 'criteria'].map((key) => [key, digest(key)]));
  const build = () => [
    { type: 'system', subtype: 'init', model: 'claude-sonnet-4-6', session_id: cold, tools: [], mcp_servers: [] },
    { type: 'assistant', session_id: cold, message: { model: 'claude-sonnet-4-6', content: [{ type: 'text' }] } },
    { type: 'result', subtype: 'success', session_id: cold, is_error: false, num_turns: 1,
      structured_output: { ...packet, verdict: 'PASS', findings: [] } },
  ];
  assert.equal(nativeReviewReceipt(build(), packet, [author], []).kind, 'native-claude');
  const json = build();
  json[2].result = JSON.stringify(json[2].structured_output);
  delete json[2].structured_output;
  json.splice(1, 0, { type: 'system', subtype: 'thinking_tokens', session_id: cold });
  assert.equal(nativeReviewReceipt(json, packet, [author], [], { format: 'json-result' }).kind, 'native-claude');
  json.at(-1).result = '```json\n' + json.at(-1).result + '\n```';
  assert.equal(nativeReviewReceipt(json, packet, [author], [], { format: 'json-result' }).verdict, 'PASS');
  json.at(-1).result += '\nLooks good.';
  assert.throws(() => nativeReviewReceipt(json, packet, [author], [], { format: 'json-result' }), /invalid full/);
  // Native Sonnet returned this malformed fence in the final-wave smoke.
  json.at(-1).result = '```json\n' + JSON.stringify({ ...packet, verdict: 'PASS', findings: [] }) + '```';
  assert.throws(() => nativeReviewReceipt(json, packet, [author], [], { format: 'json-result' }), /invalid full/);
  const duplicate = JSON.stringify({ ...packet, verdict: 'CHANGES_REQUIRED', findings: [] }).slice(0, -1) + ',"verdict":"PASS"}';
  for (const body of [duplicate, '```json\n' + duplicate + '\n```']) {
    json.at(-1).result = body;
    assert.throws(() => nativeReviewReceipt(json, packet, [author], [], { format: 'json-result' }), /invalid full/);
  }
  json.at(-1).result = 'PASS';
  assert.throws(() => nativeReviewReceipt(json, packet, [author], [], { format: 'json-result' }), /invalid full/);
  assert.throws(() => nativeReviewReceipt(build(), packet, [cold.toUpperCase()], []), /independence/);
  assert.throws(() => nativeReviewReceipt(build(), packet, [author], [cold]), /independence/);
  for (const report of [
    (events) => { events[0].tools = ['Bash']; },
    (events) => { events[0].mcp_servers = [{name: 'unapproved'}]; },
    (events) => { events[1].message.content.push({ type: 'tool_use' }); },
    (events) => { events.splice(1, 0, { type: 'user', message: { content: [{ type: 'tool_result' }] } }); },
    (events) => { events.unshift(events.pop()); },
    (events) => { events[1].message.content = []; },
    (events) => { events[1].parent_tool_use_id = 'child'; },
    (events) => { events.splice(1, 0, { type: 'rate_limit_event', session_id: cold, rate_limit_info: { status: 'allowed', isUsingOverage: true } }); },
    (events) => { events.splice(1, 0, { type: 'rate_limit_event', session_id: author, rate_limit_info: { status: 'rejected' } }); },
    (events) => { events.splice(1, 0, { type: 'rate_limit_event', session_id: cold, rate_limit_info: { status: 'allowed' } }); },
    (events) => { events[2].structured_output.tests = digest('stale'); },
    (events) => { delete events[2].structured_output; },
  ]) {
    const events = build();
    report(events);
    assert.throws(() => nativeReviewReceipt(events, packet, [author], []), /insufficient|malformed|invalid full/);
  }
});


test('successor review requires distinct dispositions for every terminal finding', () => {
  const author = '00000000-0000-4000-8000-000000000041';
  const reviewer = '00000000-0000-4000-8000-000000000042';
  const packet = Object.fromEntries(['snapshot', 'tests', 'requirements', 'criteria'].map((key) => [key, digest(key)]));
  const terminalFindings = ['First', 'Second'];
  const check = (dispositions, prior = []) => nativeReviewReceipt([
    { type: 'system', subtype: 'init', model: 'claude-sonnet-4-6', session_id: reviewer, tools: [], mcp_servers: [] },
    { type: 'assistant', session_id: reviewer, message: { model: 'claude-sonnet-4-6', content: [{ type: 'text' }] } },
    { type: 'result', subtype: 'success', session_id: reviewer, num_turns: 1, is_error: false,
      result: JSON.stringify({ ...packet, verdict: 'PASS', findings: [], dispositions }) },
  ], packet, [author], prior, { format: 'json-result', terminalFindings });
  const good = [[1, 'RESOLVED', 'Evidence A'], [2, 'RESOLVED', 'Evidence B']];
  assert.deepEqual(check(good).dispositions, good);
  for (const invalid of [[], [good[0], good[0]], [good[0], [2, 'OPEN', 'Unresolved']], [good[0], [2, 'RESOLVED', ' ']]]) {
    assert.throws(() => check(invalid), /requires a disposition/);
  }
  assert.throws(() => check(good, [reviewer]), /independence/);
});
