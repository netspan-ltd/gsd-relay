'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { claudeProcessFailure } = require('../review-runtime.js');
const { profile } = require('../adapters/claude-review.js');

const session = '10000000-1000-4000-8000-100000000001';
const start = { type: 'system', subtype: 'init', claude_code_version: profile.cliVersion,
  model: profile.model, session_id: session, apiKeySource: 'none', served_by_anthropic: true };
const terminal = { type: 'result', subtype: 'error_max_turns', is_error: true, session_id: session, num_turns: 13 };
const ndjson = (...events) => Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n');
const host = { timedOut: false, elapsedMs: 49_800, deadlineMs: 90_000 };
const exit = { status: 1, signal: null };

test('R07 audit diagnostics give trusted host failure precedence over provider output', () => {
  const output = ndjson(start, terminal);
  assert.equal(claudeProcessFailure({ status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' } },
    { ...host, timedOut: true }, output), 'hit its host timeout');
  assert.equal(claudeProcessFailure({ status: null, signal: null, error: { code: 'ENOENT' } }, host, output),
    'failed to spawn or run');
  assert.equal(claudeProcessFailure({ status: null, signal: 'SIGTERM' }, host, output),
    'was terminated by signal SIGTERM');
  assert.equal(claudeProcessFailure(exit, { ...host, elapsedMs: 90_001 }, output), 'exceeded its host deadline');
});

test('R07 audit diagnostics identify only a matched terminal provider error', () => {
  assert.equal(claudeProcessFailure(exit, host, ndjson(start, terminal)),
    'exited with provider error error_max_turns');
  for (const stream of [
    Buffer.alloc(0), Buffer.from('{'), ndjson(start), ndjson(terminal),
    ndjson(start, terminal).subarray(0, -1),
    ndjson(start, { ...terminal, session_id: 'another' }),
    ndjson({ ...start, model: 'substituted' }, terminal),
    ndjson(start, { ...terminal, subtype: ['error_max_turns'] }),
    ndjson(start, { ...terminal, is_error: false }),
    ndjson(start, terminal, terminal),
    ndjson(start, terminal, { type: 'assistant' }),
  ]) assert.equal(claudeProcessFailure(exit, host, stream), 'exited unsuccessfully (exit 1)');
});
