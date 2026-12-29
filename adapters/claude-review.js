'use strict';

const { isDeepStrictEqual } = require('node:util');
const { hash, requireProof } = require('../review-wave.js');
const { reviewResponseSchema, validateReviewResponse } = require('../review-response.js');

const profile = Object.freeze({
  mode: 'claude-structured-v1', runtime: 'claude', cliVersion: '2.1.358',
  model: 'claude-sonnet-4-6', effort: 'low', maxTurns: 1, deadlineMs: 240000,
});
const hexDigest = /^[a-f0-9]{64}$/;
const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const schema = () => JSON.stringify(reviewResponseSchema());

function claudeStructuredArguments() {
  return ['-p', '--model', profile.model, '--effort', profile.effort, '--max-turns', '1',
    '--restricted', '--tools', '', '--strict-mcp-config', '--permission-prompts', 'none',
    '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--json-schema', schema(),
    'Independently review the exact evidence on stdin. Report only new actionable findings in findings. ' +
    'Provide one ordered disposition for each prior finding, using its supplied ordinal. Copy the four evidence digests exactly. ' +
    'Use PASS only with zero new actionable findings and all prior findings resolved. Otherwise use CHANGES_REQUIRED.'];
}

function bindClaudeStructuredLaunch({ runtime, cliVersion, model, effort, wrapperInvocation, submission }) {
  requireProof(runtime === profile.runtime && cliVersion === profile.cliVersion &&
    model === profile.model && effort === profile.effort &&
    [wrapperInvocation, submission].every((value) => typeof value === 'string' && hexDigest.test(value)),
  'Unqualified structured review runtime or invocation');
  return { ...profile, wrapperInvocation, submission, schemaDigest: hash(reviewResponseSchema()),
    cliArgumentsDigest: hash(claudeStructuredArguments()) };
}

// JSON.parse accepts duplicate object keys. Inspect keys per object after
// validating JSON syntax so different disposition objects may reuse field names.
function parseUniqueObject(line) {
  const value = JSON.parse(line);
  const tokens = line.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:]/g) ?? [];
  const stack = [];
  for (const [i, token] of tokens.entries()) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const keys = stack.at(-1);
      const key = JSON.parse(token);
      requireProof(keys && !keys.has(key), 'Duplicate structured review JSON key');
      keys.add(key);
    }
  }
  requireProof(value && typeof value === 'object' && !Array.isArray(value), 'Invalid structured review event');
  return value;
}

function claudeStructuredReceipt(stream, bound, priorFindings, excludedSessions) {
  requireProof(Buffer.isBuffer(stream) && stream.length > 0 && stream.length <= 2_097_152 &&
    stream.at(-1) === 10, 'Missing, truncated or oversized structured review transcript');
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(stream).split(/\r?\n/);
  lines.pop();
  requireProof(lines.length >= 5 && lines.length <= 1000, 'Invalid structured review event count');
  const events = lines.map(parseUniqueObject);
  const start = events[0];
  const final = events.at(-1);
  const id = start.session_id;
  requireProof(start.type === 'system' && start.subtype === 'init' && start.claude_code_version === profile.cliVersion &&
    start.model === profile.model && start.apiKeySource === 'none' && start.served_by_anthropic === true &&
    typeof id === 'string' && sessionId.test(id) && Array.isArray(excludedSessions) && excludedSessions.length > 0 &&
    excludedSessions.every((entry) => typeof entry === 'string' && sessionId.test(entry) && entry.toLowerCase() !== id.toLowerCase()) &&
    isDeepStrictEqual(start.tools, ['StructuredOutput']) && isDeepStrictEqual(start.mcp_servers, []) &&
    events.every((event) => event.session_id === id && event.parent_tool_use_id == null), 'Unqualified or non-independent structured reviewer');
  requireProof(final.type === 'result' && final.subtype === 'success' && final.is_error === false &&
    (final.num_turns === 1 || final.num_turns === 2) && final.stop_reason === 'tool_use' &&
    final.terminal_reason === 'completed' && isDeepStrictEqual(final.permission_denials, []) &&
    final.safety_stops === 0 && final.queued_turn_count === 0 && final.result_index === 0 &&
    final.subagent_stats?.spawned === 0 && final.subagent_stats?.max_depth === 0 &&
    isDeepStrictEqual(Object.keys(final.modelUsage ?? {}), [profile.model]) &&
    final.modelUsage[profile.model]?.canonicalModel === profile.model &&
    final.modelUsage[profile.model].provider === 'firstParty' &&
    typeof final.result === 'string' && isDeepStrictEqual(parseUniqueObject(final.result), final.structured_output), 'Invalid or ambiguous structured review result envelope');
  const body = events.slice(1, -1);
  const allowance = body.filter((event) => event.type === 'rate_limit_event');
  requireProof(allowance.length === 1 && allowance[0].rate_limit_info?.isUsingOverage === false &&
    ['allowed', 'allowed_warning'].includes(allowance[0].rate_limit_info?.status), 'Unverified structured reviewer allowance');
  const assistant = body.filter((event) => event.type === 'assistant');
  const user = body.filter((event) => event.type === 'user');
  requireProof(body.every((event) => ['assistant', 'user', 'rate_limit_event'].includes(event.type) ||
    (event.type === 'system' && event.subtype === 'thinking_tokens')) &&
    assistant.length > 0 && typeof assistant[0].message?.id === 'string' && assistant[0].message.id.length > 0 &&
    assistant.every(({ message }) => message?.role === 'assistant' && message.model === profile.model && message.id === assistant[0].message.id &&
      Array.isArray(message.content) && message.content.length > 0) &&
    user.length === 1 && body.indexOf(user[0]) > body.indexOf(assistant.at(-1)), 'Unexpected structured review protocol event');
  const blocks = assistant.flatMap(({ message }) => message.content);
  const call = blocks.at(-1);
  const reply = user[0].message?.content;
  const terminalAssistant = assistant.at(-1);
  requireProof(assistant.slice(0, -1).every((event) => event.wire_tool_inputs == null) &&
    typeof call?.id === 'string' && isDeepStrictEqual(terminalAssistant.wire_tool_inputs, { [call.id]: call.input }),
  'Unexpected or conflicting structured review tool inputs');
  requireProof(blocks.slice(0, -1).every((block) => ['thinking', 'redacted_thinking'].includes(block?.type)) &&
    call?.type === 'tool_use' && call.name === 'StructuredOutput' && call.caller?.type === 'direct' && typeof call.id === 'string' && call.id.length > 0 &&
    Array.isArray(reply) && reply.length === 1 && reply[0]?.type === 'tool_result' && reply[0].tool_use_id === call.id &&
    (reply[0].is_error === undefined || reply[0].is_error === false) &&
    reply[0].content === 'Structured output provided successfully' &&
    isDeepStrictEqual(call.input, final.structured_output), 'Missing, conflicting or unsuccessful StructuredOutput interaction');
  return { session: id, reportedTurns: final.num_turns, response: validateReviewResponse(final.structured_output, bound, priorFindings) };
}

function qualifiedClaudeLaunch(launch) {
  requireProof(launch && isDeepStrictEqual(launch, bindClaudeStructuredLaunch(launch)),
    'Structured review launch differs from the qualified profile');
  return launch;
}

module.exports = { profile, qualifiedClaudeLaunch, claudeStructuredArguments, bindClaudeStructuredLaunch, claudeStructuredReceipt };
