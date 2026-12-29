'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { selectNextStep } = require('./orchestrator.js');
const { readGsdState, readPhasePlanIndex, phaseKey } = require('./gsd.js');
const { digest, hash, requireProof } = require('./review-wave.js');

const defaultReviewDeadlineMs = 60000;
const roles = Object.freeze({
  plan: Object.freeze({ runtime: 'claude', model: 'claude-sonnet-4-6', effort: 'medium', maxTurns: 14, deadlineMs: 150000 }),
  execute: Object.freeze({ runtime: 'codex', model: 'gpt-6.1-terra', effort: 'medium', deadlineMs: 150000 }),
  review: Object.freeze({ runtime: 'claude', model: 'claude-sonnet-4-6', effort: 'low', maxTurns: 1, deadlineMs: defaultReviewDeadlineMs }),
});
const slots = new Map([['plan', 'plan'], ['execute-1', 'execute'], ['execute-2', 'execute'], ['review-1', 'review'], ['review-2', 'review']]);
const hexDigest = /^[a-f0-9]{64}$/;
const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function nativeStage(root, slot, { readState = readGsdState, readIndex = readPhasePlanIndex } = {}) {
  const role = slots.get(slot);
  requireProof(role === 'plan' || role === 'execute', 'This slot cannot execute a GSD stage');
  const state = readState(root);
  const step = selectNextStep(state);
  requireProof(step.stage === role && step.runtime === roles[role].runtime && phaseKey(step.phase) === '1',
    'GSD does not select the authorised stage');
  if (role === 'plan') {
    const config = JSON.parse(fs.readFileSync(path.join(root, '.planning/config.json'), 'utf8'));
    requireProof(config.commit_docs === false && config.workflow?.auto_advance === false &&
      config.workflow?._auto_chain_active !== true, 'Native smoke requires an unchained planning configuration');
    return { ...step, repoRoot: root, args: step.phase + ' --skip-research --no-tracer' };
  }
  const wave = Number(slot.slice(-1));
  requireProof(step.wave === wave, 'GSD did not select the authorised wave');
  const index = readIndex(root, step.phase);
  const phase = state.phases.find(({ id }) => phaseKey(id) === phaseKey(step.phase));
  requireProof(!index.warning && (index.warnings === undefined || (Array.isArray(index.warnings) && !index.warnings.length)) &&
    index.has_checkpoints === false && phaseKey(index.phase) === phaseKey(step.phase) &&
    phaseKey(state.currentPhase) === phaseKey(step.phase) && state.stateStatus === 'executing' &&
    !phase.roadmapComplete && [null, 'missing'].includes(phase.verificationStatus) &&
    Array.isArray(index.plans) && index.plans.length === 3 && phase.plans.length === index.plans.length,
  'The native checkpoint or phase boundary is inconclusive');
  const matching = index.plans.filter((plan) => plan.wave === wave);
  requireProof(matching.length === 1 && matching[0].ready === true && matching[0].has_summary === false &&
    Array.isArray(index.ready_plans) && index.ready_plans.length === 1 && index.ready_plans[0] === matching[0].id &&
    new Set(index.plans.map(({ wave: number }) => number)).size === 3 &&
    index.plans.every((plan) => {
      const observed = phase.plans.find(({ id }) => id === plan.id);
      return [1, 2, 3].includes(plan.wave) && observed?.wave === plan.wave && observed.hasSummary === plan.has_summary &&
        plan.autonomous === true && plan.halted === false && plan.gap_closure === false &&
        Array.isArray(plan.blocked_by) && plan.blocked_by.length === 0 &&
        Array.isArray(plan.depends_on) && (plan.wave === 1 ? plan.depends_on.length === 0 :
          plan.depends_on.length === 1 && plan.depends_on[0] === index.plans.find(({ wave: number }) => number === plan.wave - 1)?.id) &&
        plan.has_summary === (plan.wave < wave);
    }), 'The permitted wave must be ready with later work still incomplete');
  return { ...step, repoRoot: root, args: step.phase + ' --wave ' + wave };
}

function requirePrivateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  requireProof(stat.isDirectory() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid?.(),
    'Native dispatch requires a private evidence directory');
}

function readEvidence(directory, name) {
  const file = path.join(directory, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  requireProof(stat?.isFile() && stat.nlink === 1 && stat.size <= 256 * 1024,
    'Native prerequisite artifact is missing or unsafe');
  const bytes = fs.readFileSync(file);
  return { record: JSON.parse(bytes), id: digest(bytes) };
}

function recordExclusive(directory, name, record) {
  const bytes = Buffer.from(JSON.stringify(record));
  const fd = fs.openSync(path.join(directory, name), 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const parent = fs.openSync(directory, 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  return digest(bytes);
}

function initializeNativeBudget(directory, base) {
  requirePrivateDirectory(directory);
  requireProof(typeof base === 'string' && /^[a-f0-9]{40}$/.test(base), 'A Git SHA-1 base is required');
  const record = { schema: 1, kind: 'native-smoke-budget', run: randomUUID(), base };
  recordExclusive(directory, 'budget.json', record);
  return record;
}

function reserveNativeSlot(directory, slot, prerequisites = []) {
  const role = slots.get(slot);
  requireProof(role, 'No dispatch budget for this slot');
  requirePrivateDirectory(directory);
  const { record: budget } = readEvidence(directory, 'budget.json');
  requireProof(budget.schema === 1 && budget.kind === 'native-smoke-budget' &&
    typeof budget.run === 'string' && sessionId.test(budget.run) && /^[a-f0-9]{40}$/.test(budget.base),
  'Invalid native dispatch budget');
  const expected = {
    plan: [], 'execute-1': ['plan'], 'review-1': ['execute-1'],
    'execute-2': ['review-1', 'accepted-1'], 'review-2': ['execute-2'],
  };
  requireProof(Array.isArray(prerequisites) && hash(prerequisites.map(({ stage }) => stage)) === hash(expected[slot]) &&
    prerequisites.every(({ id }) => typeof id === 'string' && hexDigest.test(id)),
  'Validated native prerequisite evidence is required');
  const verified = prerequisites.map(({ stage, id }) => {
    const reserved = stage === 'accepted-1' ? 'review-1' : stage;
    const reservation = readEvidence(directory, reserved + '-reserved.json');
    const evidence = readEvidence(directory, stage + '-verified.json');
    const expectedKind = stage === 'review-1' ? 'native-claude' : 'native';
    requireProof(evidence.id === id && evidence.record?.schema === 1 && evidence.record.stage === stage &&
      evidence.record.kind === expectedKind && evidence.record.verified === true &&
      (stage !== 'review-1' || (evidence.record.runtime === roles.review.runtime && evidence.record.model === roles.review.model &&
        evidence.record.effort === roles.review.effort && typeof evidence.record.session === 'string' && sessionId.test(evidence.record.session))) &&
      evidence.record.run === budget.run && evidence.record.base === budget.base && evidence.record.reservation === reservation.id &&
      reservation.record.run === budget.run && reservation.record.base === budget.base && reservation.record.slot === reserved &&
      (stage === 'plan' || (typeof evidence.record.snapshot === 'string' && hexDigest.test(evidence.record.snapshot))),
    'Native prerequisite artifact is stale or invalid');
    return evidence.record;
  });
  if (slot === 'execute-2') {
    const review = readEvidence(directory, 'review-1-reserved.json').record;
    const execution = readEvidence(directory, 'execute-1-verified.json');
    const implementation = readEvidence(directory, 'execute-1-reserved.json');
    requireProof(hash(review.prerequisites) === hash([{ stage: 'execute-1', id: execution.id }]) &&
      execution.record.reservation === implementation.id && implementation.record.slot === 'execute-1' &&
      implementation.record.run === budget.run && implementation.record.base === budget.base &&
      execution.record.kind === 'native' && execution.record.verified === true &&
      execution.record.run === budget.run && execution.record.base === budget.base &&
      verified[0].verdict === 'PASS' && verified[0].snapshot === execution.record.snapshot &&
      verified[1].snapshot === verified[0].snapshot && verified[1].review === prerequisites[0].id,
    'Accepted review does not cover the exact completed implementation');
  }
  return recordExclusive(directory, slot + '-reserved.json',
    { schema: 1, run: budget.run, base: budget.base, slot, ...roles[role], prerequisites });
}

function nativeReviewReceipt(events, packet, authors, priorReviewers, { format = 'structured', terminalFindings } = {}) {
  requireProof(Array.isArray(events) && events.length > 0 && events.length <= 1000 &&
    Array.isArray(authors) && authors.length > 0 && Array.isArray(priorReviewers) &&
    [...authors, ...priorReviewers].every((id) => typeof id === 'string' && sessionId.test(id)) &&
    [packet?.snapshot, packet?.tests, packet?.requirements, packet?.criteria].every((value) =>
      typeof value === 'string' && hexDigest.test(value)), 'Invalid native review evidence');
  const start = events.filter((event) => event.type === 'system' && event.subtype === 'init');
  const finish = events.filter((event) => event.type === 'result');
  const messages = events.filter((event) => event.type === 'assistant');
  requireProof(start.length === 1 && finish.length === 1 && messages.length > 0 &&
    events[0] === start[0] && events.at(-1) === finish[0] &&
    events.slice(1, -1).every(({ type, subtype, session_id: session }) => ['assistant', 'rate_limit_event'].includes(type) ||
      (type === 'system' && subtype === 'thinking_tokens' && session === start[0].session_id)) &&
    start[0].model === roles.review.model && typeof start[0].session_id === 'string' && sessionId.test(start[0].session_id) &&
    Array.isArray(start[0].tools) && start[0].tools.length === 0 &&
    Array.isArray(start[0].mcp_servers) && start[0].mcp_servers.length === 0 &&
    ![...authors, ...priorReviewers].some((id) => id.toLowerCase() === start[0].session_id.toLowerCase()) &&
    messages.every(({ session_id: session, parent_tool_use_id: parent, message }) => session === start[0].session_id &&
      parent == null && message?.model === roles.review.model && Array.isArray(message.content) && message.content.length > 0 &&
      message.content.every(({ type }) => ['text', 'thinking', 'redacted_thinking'].includes(type))) &&
    events.filter(({ type }) => type === 'rate_limit_event').every((event) =>
      event.session_id === start[0].session_id && event.rate_limit_info?.isUsingOverage === false &&
      ['allowed', 'allowed_warning'].includes(event.rate_limit_info?.status)),
  'Native reviewer independence or tool isolation evidence is insufficient');
  const result = finish[0];
  let output = result.structured_output;
  if (format === 'json-result') {
    try {
      const body = typeof result.result === 'string' ? result.result.trim() : '';
      const fenced = /^```json\r?\n([\s\S]*?)\r?\n```$/.exec(body);
      const json = fenced ? fenced[1] : body;
      output = JSON.parse(json);
      // Scan complete strings so punctuation inside quoted values cannot be mistaken for a key.
      const keys = [...json.matchAll(/("(?:\\[\s\S]|[^"\\])*")\s*(:)?/g)]
        .filter((match) => match[2]).map((match) => JSON.parse(match[1]));
      if (keys.length !== new Set(keys).size) output = null;
    } catch { output = null; }
  } else requireProof(format === 'structured', 'Unknown native review receipt format');
  const keys = ['criteria', 'findings', 'requirements', 'snapshot', 'tests', 'verdict'];
  if (terminalFindings) keys.push('dispositions');
  requireProof(output && typeof output === 'object' && !Array.isArray(output) &&
    hash(Object.keys(output).sort()) === hash(keys.sort()),
  'Missing or invalid full native review receipt');
  requireProof(result.session_id === start[0].session_id && result.subtype === 'success' && result.is_error === false &&
    result.num_turns === 1 && output?.snapshot === packet.snapshot && output?.tests === packet.tests &&
    output?.requirements === packet.requirements && output?.criteria === packet.criteria &&
    ['PASS', 'CHANGES_REQUIRED'].includes(output.verdict) &&
    Array.isArray(output.findings) && output.findings.length <= 16 &&
    output.findings.every((value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 512) &&
    (output.verdict === 'PASS' ? output.findings.length === 0 : output.findings.length > 0),
  'Missing, stale, or malformed structured native review verdict');
  if (terminalFindings) requireProof(Array.isArray(output.dispositions) && output.dispositions.length === terminalFindings.length &&
    output.dispositions.every((item, index) => Array.isArray(item) && item.length === 3 &&
      item[0] === index + 1 && ['RESOLVED', 'OPEN'].includes(item[1]) &&
      typeof item[2] === 'string' && item[2].trim().length > 0 && item[2].length <= 1024 &&
      (output.verdict !== 'PASS' || item[1] === 'RESOLVED')),
  'Successor review requires a disposition for every terminal finding');
  return { schema: 1, kind: 'native-claude', session: result.session_id, ...roles.review,
    snapshot: output.snapshot, tests: output.tests, requirements: output.requirements, criteria: output.criteria,
    verdict: output.verdict, findings: output.findings, ...(terminalFindings ? { dispositions: output.dispositions } : {}) };
}

module.exports = { defaultReviewDeadlineMs, nativeStage, initializeNativeBudget, reserveNativeSlot, nativeReviewReceipt };
