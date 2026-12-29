'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { claudeStructuredReceipt, profile, claudeStructuredArguments, bindClaudeStructuredLaunch,
  qualifiedClaudeLaunch } = require('../adapters/claude-review.js');
const { nativeReviewReceipt } = require('../native-milestone.js');
const { digest } = require('../review-wave.js');

const fixturePath = path.join(__dirname, 'fixtures', 'claude-structured-smoke.ndjson');
const fixture = fs.readFileSync(fixturePath);
const decode = (raw) => raw.toString().trim().split('\n').map(JSON.parse);
const encode = (events) => Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n');
const prior = Array.from({ length: 6 }, (_, index) => 'Original finding ' + (index + 1));
const excluded = ['00000000-0000-4000-8000-000000000001'];
const bound = decode(fixture).at(-1).structured_output;

function update(mutator) {
  const events = decode(fixture);
  mutator(events, events.at(-1), events.find(({ type, message }) =>
    type === 'assistant' && message.content.some(({ type }) => type === 'tool_use')).message.content[0]);
  return encode(events);
}

function body(mutator) {
  return update((events, final, call) => {
    mutator(final.structured_output);
    call.input = final.structured_output;
    events.find(({ wire_tool_inputs }) => wire_tool_inputs).wire_tool_inputs[call.id] = call.input;
    final.result = JSON.stringify(call.input);
  });
}

test('CRG-26: synthetic Claude structured protocol is accepted only under the amended profile', () => {
  // Carry independently authored synthetic NDJSON across the same capture boundary.
  const child = spawnSync(process.execPath, ['-e', "const fs=require('node:fs');fs.writeFileSync(1,fs.readFileSync(process.argv[1]))", fixturePath], { timeout: 5000 });
  assert.equal(child.status, 0);
  assert.equal(digest(child.stdout), digest(fixture));
  assert.equal(claudeStructuredReceipt(child.stdout, bound, prior, excluded).response.verdict, 'PASS');
  assert.throws(() => nativeReviewReceipt(decode(fixture), bound, excluded, []), /reviewer|tool|turn/i);
  const events = decode(fixture);
  const { snapshot, tests, requirements, criteria } = bound;
  const legacyBody = { snapshot, tests, requirements, criteria, verdict: 'PASS', findings: [] };
  const legacy = [{ ...events[0], tools: [] }, {
    ...events.find(({ type }) => type === 'assistant'),
    message: { model: profile.model, content: [{ type: 'text', text: JSON.stringify(legacyBody) }] },
  }, { ...events.at(-1), structured_output: legacyBody }];
  assert.throws(() => nativeReviewReceipt(legacy, bound, excluded, []), /malformed structured native review verdict/);
  legacy.at(-1).num_turns = 1;
  assert.equal(nativeReviewReceipt(legacy, bound, excluded, []).verdict, 'PASS');
  assert.equal(claudeStructuredReceipt(body((output) => {
    output.verdict = 'CHANGES_REQUIRED';
    output.findings = ['Scope is too narrow.'];
    output.dispositions[0].status = 'OPEN';
  }), bound, prior, excluded).response.verdict, 'CHANGES_REQUIRED');
});

test('CRG-26: protocol drift, refusal, nesting, extra tools and conflicting envelopes fail closed', () => {
  for (const [name, mutate] of [
    ['missing turns', (_, final) => delete final.num_turns],
    ['text turns', (_, final) => { final.num_turns = '2'; }],
    ['excessive turns', (_, final) => { final.num_turns = 3; }],
    ['second result', (events, final) => events.splice(-1, 0, final)],
    ['prose conflict', (_, final) => { final.result = 'PASS'; }],
    ['conflicting wire input', (events, _, call) => { events.find(({ wire_tool_inputs }) => wire_tool_inputs)
      .wire_tool_inputs[call.id] = {}; }],
    ['different body', (_, final, call) => { call.input.verdict = 'CHANGES_REQUIRED'; }],
    ['refusal', (_, final) => { final.stop_reason = 'refusal'; }],
    ['overflow', (_, final) => { final.subtype = 'error_max_turns'; }],
    ['new CLI', (events) => { events[0].claude_code_version = '2.1.359'; }],
    ['MCP', (events) => { events[0].mcp_servers = [{ name: 'unexpected' }]; }],
    ['wrong model', (_, final) => { final.modelUsage['other-model'] = {}; }],
    ['token billing', (events) => { events[0].apiKeySource = 'user'; }],
    ['overage', (events) => { events.find(({ type }) => type === 'rate_limit_event').rate_limit_info.isUsingOverage = true; }],
    ['nested process', (events) => { events.find(({ type }) => type === 'assistant').parent_tool_use_id = 'nested'; }],
    ['extra message', (events) => { events.find(({ type }) => type === 'assistant').message.id = 'another'; }],
    ['Bash', (_, __, call) => { call.name = 'Bash'; }],
    ['extra tool', (events, _, call) => events.find(({ type, wire_tool_inputs }) =>
      type === 'assistant' && wire_tool_inputs).message.content.unshift(call)],
    ['tool refused', (events) => { events.find(({ type }) => type === 'user').message.content[0].is_error = true; }],
    ['wrong response ID', (events) => { events.find(({ type }) => type === 'user').message.content[0].tool_use_id = 'other'; }],
    ['second response', (events) => events.splice(-1, 0, events.find(({ type }) => type === 'user'))],
  ]) assert.throws(() => claudeStructuredReceipt(update(mutate), bound, prior, excluded), Error, name);
  const duplicate = Buffer.from(fixture.toString().replace('"num_turns":2', '"num_turns":1,"num_turns":2'));
  assert.throws(() => claudeStructuredReceipt(duplicate, bound, prior, excluded), /Duplicate/);
  for (const incomplete of [fixture.subarray(0, -1), fixture.subarray(0, -100), Buffer.from('{}\ninvalid\n{}\n{}\n{}\n')]) {
    assert.throws(() => claudeStructuredReceipt(incomplete, bound, prior, excluded));
  }
});

test('CRG-26: syntactically valid structured PASS still needs exact evidence and semantic verdict', () => {
  for (const mutate of [
    (out) => { out.version = '2'; },
    (out) => { out.snapshot = digest('other snapshot'); },
    (out) => { delete out.requirements; },
    (out) => { out.dispositions = []; },
    (out) => { delete out.dispositions; },
    (out) => { out.dispositions[2].finding = 2; },
    (out) => { out.dispositions[2].finding = 42; },
    (out) => { out.dispositions[2].status = 'OPEN'; },
    (out) => { out.dispositions[2].rationale = ''; },
    (out) => { out.findings = out.dispositions.map(({ finding, status, rationale }) => [finding, status, rationale]); out.dispositions = []; },
    (out) => { out.findings = ['An unresolved issue.']; },
    (out) => { out.verdict = 'CHANGES_REQUIRED'; },
    (out) => { out.elapsedMs = 1; },
  ]) assert.throws(() => claudeStructuredReceipt(body(mutate), bound, prior, excluded), /contract|disposition/);
  assert.throws(() => claudeStructuredReceipt(fixture, bound, prior, [decode(fixture)[0].session_id]), /independent/);
});

test('CRG-26: launch binds the exact qualified schema, CLI and isolation wrapper', () => {
  const args = claudeStructuredArguments();
  assert.equal(args[args.indexOf('--max-turns') + 1], '1');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  const input = { ...profile, wrapperInvocation: digest('isolated wrapper'), submission: digest('submit input') };
  const boundLaunch = bindClaudeStructuredLaunch(input);
  assert.deepEqual(qualifiedClaudeLaunch(boundLaunch), boundLaunch);
  for (const changed of [
    { runtime: 'codex' }, { cliVersion: '2.1.359' }, { model: 'opus' }, { effort: 'high' },
    { cliArgumentsDigest: digest('other CLI flags') }, { schemaDigest: digest('other schema') },
    { maxTurns: 2 }, { deadlineMs: 60000 },
  ]) assert.throws(() => qualifiedClaudeLaunch({ ...boundLaunch, ...changed }), /qualified/i);
});
