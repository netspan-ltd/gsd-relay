'use strict';

const { digest, hash, requireProof } = require('./review-wave.js');

const fields = ['preflight', 'launch', 'exit', 'stream', 'report'];
const model = 'claude-sonnet-4-6';
const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });

function validateNyquistEvidence(spec, claim, approval, reportPath, capture, expected) {
  requireProof(/^[0-9a-f]{64}$/.test(expected) && fields.every((field) =>
    Buffer.isBuffer(capture?.[field]) && capture[field].length > 0 &&
    capture[field].length <= (field === 'stream' ? 2_097_152 : 65_536)), 'Complete bounded Nyquist capture required');
  requireProof(hash([hash(claim), ...fields.map((field) => digest(capture[field]))]) === expected,
    'Nyquist capture does not match the trusted claim fingerprint');
  const preflight = JSON.parse(decoder.decode(capture.preflight));
  const launch = JSON.parse(decoder.decode(capture.launch));
  const exit = JSON.parse(decoder.decode(capture.exit));
  requireProof(preflight.exactStartup === true && preflight.sentinel === true && preflight.credentialHiddenFromTool === true &&
    preflight.noToolNetwork === true && preflight.readonlyGit === true && preflight.providerDispatches === 0 &&
    typeof preflight.configuration === 'string' && /^[0-9a-f]{64}$/.test(preflight.configuration) &&
    preflight.accepted === spec.base && preflight.candidate === claim.before && preflight.checkpoint?.checkpoint === approval.checkpoint &&
    preflight.checkpoint.policy === claim.policy && preflight.checkpoint.phase === claim.phase &&
    launch.before === claim.before && launch.report === reportPath && launch.model === model && launch.effort === 'low' &&
    launch.maxTurns === 8 && launch.timeoutMs === 90_000 && exit.status === 0 && exit.signal === null && exit.error === undefined,
  'Captured Nyquist launch, preflight or exit does not establish a successful audit');
  const events = decoder.decode(capture.stream).trimEnd().split('\n').map((line) => JSON.parse(line));
  const starts = events.filter((entry) => entry.type === 'system' && entry.subtype === 'init');
  const end = events.at(-1);
  const session = starts[0]?.session_id;
  requireProof(starts.length === 1 && typeof session === 'string' && sessionPattern.test(session) &&
    starts[0].model === model && hash(starts[0].tools) === hash(['Bash']) && hash(starts[0].mcp_servers) === hash([]) &&
    events.filter((entry) => entry.type === 'result').length === 1 &&
    events.slice(0, events.indexOf(starts[0])).every((entry) => entry.type === 'control_response' ||
      (entry.type === 'system' && ['hook_started', 'hook_response'].includes(entry.subtype) && entry.session_id === session)) &&
    end?.type === 'result' && end.subtype === 'success' && end.is_error === false && end.session_id === session &&
    Number.isSafeInteger(end.num_turns) && end.num_turns > 0 && end.num_turns <= launch.maxTurns &&
    events.some((entry) => entry.type === 'system' && entry.subtype === 'hook_response' && entry.session_id === session &&
      entry.exit_code === 0 && entry.stdout === 'NYQUIST-SANDBOX-OK'),
  'Native Nyquist session did not settle successfully');
  const allowance = events.filter((entry) => entry.type === 'rate_limit_event');
  requireProof(allowance.length > 0 && allowance.every((entry) => entry.session_id === session &&
    entry.rate_limit_info?.isUsingOverage === false && ['allowed', 'allowed_warning'].includes(entry.rate_limit_info.status)),
  'Native Nyquist allowance evidence is invalid');
  const tools = new Map();
  let test = false;
  let written = false;
  let timestamp;
  // The retained runner wrote the report through a literal here-document. Compare the
  // observed write with the captured bytes. Never execute any captured command.
  const literalWrite = "cat > /fixture/" + reportPath + " << 'EOF'\n" + decoder.decode(capture.report) + 'EOF\n';
  for (const event of events.slice(events.indexOf(starts[0]) + 1, -1)) {
    if (event.type === 'rate_limit_event') continue;
    if (event.type === 'assistant') {
      requireProof(event.session_id === session && event.parent_tool_use_id == null && event.message?.model === model &&
        Array.isArray(event.message.content), 'Unrelated Nyquist assistant event');
      timestamp = event.timestamp;
      for (const item of event.message.content) {
        if (['text', 'thinking', 'redacted_thinking'].includes(item.type)) continue;
        requireProof(item.type === 'tool_use' && item.name === 'Bash' && typeof item.id === 'string' &&
          typeof item.input?.command === 'string' && !tools.has(item.id), 'Unexpected Nyquist tool call');
        tools.set(item.id, { command: item.input.command, responded: false });
      }
      continue;
    }
    requireProof(event.type === 'user' && event.session_id === session && event.parent_tool_use_id == null &&
      Array.isArray(event.message?.content) && event.message.content.length === 1, 'Unexpected native Nyquist stream event');
    const item = event.message.content[0];
    const call = tools.get(item.tool_use_id);
    requireProof(item.type === 'tool_result' && call && !call.responded, 'Unmatched Nyquist tool result');
    call.responded = true;
    if (item.is_error !== false || typeof item.content !== 'string') continue;
    if (/\bnode --test sentinel\.test\.cjs\b/.test(call.command) &&
      ['final qualification passed', '# pass 1', '# fail 0'].every((text) => item.content.includes(text))) test = true;
    if (call.command.startsWith(literalWrite) && call.command.slice(literalWrite.length) === 'echo "Written."') {
      written = item.content.trim() === 'Written.';
    }
  }
  requireProof(test && written && [...tools.values()].every(({ responded }) => responded) &&
    typeof timestamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp) &&
    Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString() === timestamp, 'Missing exact report write, successful test or session timestamp');
  return { session, date: timestamp, inputTree: preflight.candidateTree, acceptedTree: preflight.acceptedTree };
}

module.exports = { validateNyquistEvidence };
