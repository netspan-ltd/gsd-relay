'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const state = require('../runtime-state.js');

function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd relay runtime '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function entropy(byte) {
  return (size) => Buffer.alloc(size, byte);
}

test('allows exactly one atomic owner and only exact tokens can adopt', (t) => {
  const root = repository(t);
  const first = state.claimRunOwnership(root, { pid: 101, now: () => 10, randomBytes: entropy(1) });
  const second = state.claimRunOwnership(root, { pid: 102, now: () => 11, randomBytes: entropy(2), isProcessAlive: () => true });
  assert.equal(first.claimed, true);
  assert.deepEqual(second, { claimed: false, reason: 'already-running' });
  assert.deepEqual(state.adoptRunOwnership(root, { token: '0'.repeat(64), pid: 202 }), { adopted: false, reason: 'invalid-token' });
  assert.equal(state.adoptRunOwnership(root, { token: first.token, pid: 202, now: () => 12, randomBytes: entropy(3) }).adopted, true);
  assert.equal(state.inspectRunOwnership(root, { isProcessAlive: () => true }).owner.pid, 202);
});

test('persists only quota as restart eligible and releases its exact owner', (t) => {
  const root = repository(t);
  for (const [exitCode, eligible] of [[4, true], [0, false], [3, false], [5, false]]) {
    const claim = state.claimRunOwnership(root, { pid: 300 + exitCode, now: () => exitCode + 1, randomBytes: entropy(exitCode + 10) });
    const recorded = state.recordRunExit(root, { token: claim.token, exitCode, now: () => exitCode + 20, randomBytes: entropy(exitCode + 20) });
    assert.equal(recorded.recorded, true);
    assert.equal(recorded.record.restartEligible, eligible);
    assert.equal(state.readLastExit(root).restartEligible, eligible);
    assert.equal(state.inspectRunOwnership(root).owned, false);
  }
});

test('reclaims a stale owner but fails closed for malformed and symlink records', (t) => {
  const root = repository(t);
  const first = state.claimRunOwnership(root, { pid: 400, now: () => 1, randomBytes: entropy(4) });
  const reclaimed = state.claimRunOwnership(root, { pid: 401, now: () => 2, randomBytes: entropy(5), isProcessAlive: () => false });
  assert.equal(first.claimed, true);
  assert.equal(reclaimed.claimed, true);
  const ownerFile = path.join(root, '.gsd', 'gsd-relay-owner', 'owner.json');
  fs.writeFileSync(ownerFile, '{broken');
  assert.deepEqual(state.inspectRunOwnership(root), { owned: false, reason: 'invalid-owner' });
  const exitFile = path.join(root, '.gsd', 'gsd-relay-last-exit.json');
  fs.symlinkSync(ownerFile, exitFile);
  assert.equal(state.readLastExit(root), null);
});

test('unconfirmed cleanup preserves ownership even after the supervisor exits', (t) => {
  const root = repository(t);
  const owner = state.claimRunOwnership(root, { pid: 301 });
  const exit = state.recordRunExit(root, { token: owner.token, exitCode: 3, cause: 'cancelled', cleanupFailed: true });
  assert.equal(exit.released, false);
  assert.equal(state.readLastExit(root).restartEligible, false);
  assert.deepEqual(state.claimRunOwnership(root, { pid: 302, isProcessAlive: () => false }), {
    claimed: false, reason: 'unconfirmed-cleanup',
  });
});

test('an interrupted owner with dispatch progress cannot be reclaimed without its exit audit', (t) => {
  const root = repository(t);
  const owner = state.claimRunOwnership(root, { pid: 301 });
  state.updateRunProgress(root, { token: owner.token, progress: { phase: '1', stage: 'plan', runtime: 'claude', startedAt: Date.now() } });
  fs.mkdirSync(path.join(root, '.gsd', 'gsd-relay-last-exit.json'));
  assert.throws(() => state.recordRunExit(root, { token: owner.token, exitCode: 3, cause: 'cancelled', cleanupFailed: true }));
  assert.deepEqual(state.claimRunOwnership(root, { pid: 302, isProcessAlive: () => false }), {
    claimed: false, reason: 'unconfirmed-cleanup',
  });
});

test('runtime records stay below ignored .gsd and do not create planning artifacts', (t) => {
  const root = repository(t);
  const claim = state.claimRunOwnership(root, { pid: 500, now: () => 1, randomBytes: entropy(6) });
  state.recordRunExit(root, { token: claim.token, exitCode: 4, now: () => 2, randomBytes: entropy(7) });
  assert.deepEqual(fs.readdirSync(root).sort(), ['.gsd']);
  assert.equal(fs.existsSync(path.join(root, '.planning')), false);
});

test('seed baseline round-trips sorted paths and fails closed on absent or malformed records', (t) => {
  const root = repository(t);
  // No seed recorded yet.
  assert.equal(state.readSeedBaseline(root), null);
  assert.equal(state.hasSeedBaseline(root), false);
  // Written sorted and read back.
  const written = state.writeSeedBaseline(root, { paths: ['src/b.ts', '.env.worktree', 'src/a.ts'], now: () => 42, randomBytes: entropy(9) });
  assert.deepEqual(written.record, { version: 1, paths: ['.env.worktree', 'src/a.ts', 'src/b.ts'], capturedAt: 42 });
  assert.deepEqual(state.readSeedBaseline(root), ['.env.worktree', 'src/a.ts', 'src/b.ts']);
  assert.equal(state.hasSeedBaseline(root), true);
  // Non-string paths are rejected before any write.
  assert.throws(() => state.writeSeedBaseline(root, { paths: ['ok', 7] }), TypeError);
  // A malformed record reads back as null (fail closed), and strict surfaces the error — but the file
  // is still PRESENT, so hasSeedBaseline stays true (init must not re-seed over a corrupt file).
  fs.writeFileSync(path.join(root, '.gsd', 'gsd-relay-seed-baseline.json'), '{"version":1,"paths":"nope"}\n');
  assert.equal(state.readSeedBaseline(root), null);
  assert.equal(state.hasSeedBaseline(root), true);
  assert.throws(() => state.readSeedBaseline(root, { strict: true }));
  // The seed record lives under the ignored .gsd dir, not .planning.
  assert.equal(fs.existsSync(path.join(root, '.planning')), false);
});

test('a manual launch cannot replace a detached reservation while its child adopts', (t) => {
  const root = repository(t);
  const parent = state.claimRunOwnership(root, { pid: 600, detaching: true });
  const contender = state.claimRunOwnership(root, { pid: 601, isProcessAlive: () => false });
  assert.deepEqual(contender, { claimed: false, reason: 'unconfirmed-detach' });
  assert.equal(state.adoptRunOwnership(root, { token: parent.token, pid: 602 }).adopted, true);
  assert.equal(state.inspectRunOwnership(root, { isProcessAlive: () => true }).owner.pid, 602);
});

test('isRelayRuntimePath recognises only the relay\'s own .gsd runtime files', () => {
  const token = 'ab'.repeat(32);
  for (const relay of [
    '.gsd/gsd-relay-owner/owner.json',
    '.gsd/gsd-relay-last-exit.json',
    '.gsd/gsd-relay-seed-baseline.json',
    '.gsd/gsd-relay-seed-baseline.json.deadbeef.tmp',
    '.gsd/gsd-relay-last-exit.json.0123abcd.tmp',
    `.gsd/gsd-relay-owner.stale-${token}/owner.json`,
  ]) {
    assert.equal(state.isRelayRuntimePath(relay), true, `${relay} is relay-owned`);
  }
  for (const other of [
    '.gsd',
    '.gsd/gsd-relay-seed-baseline.json.nothex.tmp',
    '.gsd/gsd-relay-seed-baseline.json..tmp',
    '.gsd/random.tmp',
    '.gsd/other-tool.json',
    '.gsd/gsd-relay-owner',
    '.gsd/gsd-relay-owner/../escape.json',
    '.gsd/nested/gsd-relay-last-exit.json',
    '.gsd/gsd-relay-owner.stale-nothex/owner.json',
    'src/anything.ts',
    '.gsdx/gsd-relay-owner/owner.json',
    'gsd-relay-last-exit.json',
    '',
    undefined,
  ]) {
    assert.equal(state.isRelayRuntimePath(other), false, `${String(other)} is not relay-owned`);
  }
});


test('progress is owner-bound and exit metadata retains validated coordinates', (t) => {
  const root = repository(t);
  const { token } = state.claimRunOwnership(root);
  const progress = { phase: '6', stage: 'verify', runtime: 'claude', startedAt: 123 };
  assert.equal(state.updateRunProgress(root, { token: '0'.repeat(64), progress }), false);
  assert.equal(state.updateRunProgress(root, { token, progress }), true);
  assert.deepEqual(state.inspectRunOwnership(root).owner.progress, progress);
  assert.throws(() => state.updateRunProgress(root, { token, progress: { ...progress, stage: 'bad' } }));
  state.recordRunExit(root, { token, exitCode: 3, cause: 'cancelled', cleanupFailed: false });
  assert.deepEqual(state.readLastExit(root).progress, progress);
  assert.equal(state.readLastExit(root).restartEligible, false);
});
