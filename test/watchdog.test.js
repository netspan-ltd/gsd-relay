'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { main } = require('../bin/gsd-relay.js');
const state = require('../runtime-state.js');
const { watchQuotaStops } = require('../watchdog.js');

test('legacy restart records cannot dispatch or reserve through watchdog or a stale quota token', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-quota-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = state.claimRunOwnership(root);
  const exit = state.recordRunExit(root, { token: owner.token, exitCode: 4 }).record;
  assert.equal(exit.restartEligible, true);
  const readState = () => ({ workRemaining: true });
  const launch = () => assert.fail('unexpected detached launch');
  const stderr = { write: text => assert.match(text, /automatic quota restart is disabled/) };
  assert.equal(await watchQuotaStops({ repoRoot: root, readState, launchDetached: launch, stderr }), 3);
  assert.equal(await main(['watchdog'], {
    cwd: root, watchdogReadState: readState, spawnChild: launch, stderr,
  }), 3);
  assert.deepEqual(state.claimRunOwnership(root, { quotaToken: exit.token, detaching: true }),
    { claimed: false, reason: 'automatic-quota-restart-disabled' });
  assert.deepEqual(state.readLastExit(root), exit);
  assert.equal(state.inspectRunOwnership(root).reason, 'unowned');
  const manual = state.claimRunOwnership(root);
  assert.equal(manual.claimed, true);
  assert.equal(state.claimRunOwnership(root).claimed, false);
});

test('watchdog still reports finished and malformed native work without launching', async () => {
  for (const [state, exit] of [[{ workRemaining: false }, 0], [{ workRemaining: 'false' }, 5]]) {
    assert.equal(await watchQuotaStops({
      repoRoot: '/fixture', readState: () => state,
      launchDetached: () => assert.fail('unexpected launch'),
      stderr: { write() {} },
    }), exit);
  }
});

test('a failed native lookup stops without spawning or changing existing state', async () => {
  assert.equal(await watchQuotaStops({
    repoRoot: '/fixture',
    readState() { throw new Error('fixture'); },
    launchDetached() { assert.fail('unexpected launch'); },
    stderr: { write(text) { assert.match(text, /could not be verified/); } },
  }), 5);
});
