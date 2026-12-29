'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { runPhaseLoop, EXIT_CODES } = require('../orchestrator.js');
const { inspectResumeBoundary, assertResumeBoundary, readDirtyPaths } = require('../resume-boundary.js');

// Isolate real-git fixtures from the machine's global/system git config (gpgsign, hooksPath, ...).
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function git(repoRoot, args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', env: GIT_ENV });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function createRepository(t) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd relay boundary '));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  git(repoRoot, ['init']);
  git(repoRoot, ['config', 'user.name', 'Fixture']);
  git(repoRoot, ['config', 'user.email', 'fixture@example.test']);
  git(repoRoot, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'original\n');
  fs.mkdirSync(path.join(repoRoot, '.planning'));
  fs.writeFileSync(path.join(repoRoot, '.planning', 'STATE.md'), 'state\n');
  git(repoRoot, ['add', 'tracked.txt', '.planning/STATE.md']);
  git(repoRoot, ['commit', '-m', 'fixture']);
  return repoRoot;
}

test('allows a clean canonical repository with shell-free Git argv inspection', (t) => {
  const repoRoot = createRepository(t);
  const calls = [];
  const result = inspectResumeBoundary(repoRoot, {
    runGitImpl(cwd, args) {
      calls.push({ cwd, args });
      return git(cwd, args);
    },
  });
  assert.deepEqual(result, { allowed: true, reason: null, paths: [] });
  assert.deepEqual(calls.slice(0, 2).map(({ args }) => args), [
    ['rev-parse', '--show-toplevel'], ['status', '--porcelain', '-z', '--untracked-files=all'],
  ]);
  assert.ok(calls.every(({ cwd }) => cwd === fs.realpathSync(repoRoot)));
});

test('rejects malformed, agent-branch, and residual-agent worktree evidence without mutation', (t) => {
  const repoRoot = createRepository(t);
  const root = fs.realpathSync(repoRoot);
  const clean = new Map([
    ['rev-parse --show-toplevel', `${root}\n`],
    ['status --porcelain -z --untracked-files=all', ''],
    ['rev-parse --abbrev-ref HEAD', 'main\n'],
    ['rev-parse --git-common-dir', '.git\n'],
    ['worktree list --porcelain', `worktree ${root}\nHEAD 123\nbranch refs/heads/main\n\n`],
  ]);
  const inspect = (overrides) => inspectResumeBoundary(repoRoot, {
    runGitImpl: (_cwd, args) => overrides.get(args.join(' ')),
  });
  assert.deepEqual(inspect(clean), { allowed: true, reason: null, paths: [] });

  const agent = new Map(clean);
  agent.set('rev-parse --abbrev-ref HEAD', 'agent-fixture\n');
  assert.deepEqual(inspect(agent), { allowed: false, reason: 'agent-worktree-branch', paths: [] });

  const agentPath = path.join(repoRoot, 'agent-fixture');
  fs.mkdirSync(agentPath);
  const residual = new Map(clean);
  residual.set('worktree list --porcelain', [
    `worktree ${root}\nHEAD 123\nbranch refs/heads/main`,
    `worktree ${agentPath}\nHEAD 456\nbranch refs/heads/agent-fixture`, '',
  ].join('\n\n'));
  assert.deepEqual(inspect(residual), {
    allowed: false, reason: 'residual-agent-worktree', paths: [fs.realpathSync(agentPath)],
  });

  const duplicate = new Map(clean);
  duplicate.set('worktree list --porcelain', [
    `worktree ${root}\nHEAD 123\nbranch refs/heads/main`,
    `worktree ${root}\nHEAD 456\nbranch refs/heads/main`, '',
  ].join('\n\n'));
  assert.deepEqual(inspect(duplicate), { allowed: false, reason: 'malformed-worktree-evidence', paths: [] });

  const malformed = new Map(clean);
  malformed.set('worktree list --porcelain', `worktree ${root}\nbranch refs/heads/main\n\n`);
  assert.deepEqual(inspect(malformed), { allowed: false, reason: 'malformed-worktree-evidence', paths: [] });
});

test('refuses dirty tracked and untracked files without changing user bytes', (t) => {
  const repoRoot = createRepository(t);
  const tracked = path.join(repoRoot, 'tracked.txt');
  const untracked = path.join(repoRoot, 'untracked sentinel.txt');
  fs.writeFileSync(tracked, 'user work\n');
  fs.writeFileSync(untracked, 'keep this private\n');
  const before = {
    tracked: fs.readFileSync(tracked),
    untracked: fs.readFileSync(untracked),
    entries: fs.readdirSync(repoRoot).sort(),
    head: git(repoRoot, ['rev-parse', 'HEAD']),
    index: git(repoRoot, ['ls-files', '--stage']),
    planning: fs.readFileSync(path.join(repoRoot, '.planning', 'STATE.md')),
  };

  const result = inspectResumeBoundary(repoRoot);
  assert.deepEqual(result, { allowed: false, reason: 'dirty-working-tree', paths: ['tracked.txt', 'untracked sentinel.txt'] });
  assert.doesNotMatch(JSON.stringify(result), /user work|keep this private/);
  assert.throws(() => assertResumeBoundary(repoRoot), (error) =>
    error.code === 'RESUME_BOUNDARY_BLOCKED' && error.result.reason === 'dirty-working-tree');
  assert.deepEqual(fs.readFileSync(tracked), before.tracked);
  assert.deepEqual(fs.readFileSync(untracked), before.untracked);
  assert.deepEqual(fs.readdirSync(repoRoot).sort(), before.entries);
  assert.equal(git(repoRoot, ['rev-parse', 'HEAD']), before.head);
  assert.equal(git(repoRoot, ['ls-files', '--stage']), before.index);
  assert.deepEqual(fs.readFileSync(path.join(repoRoot, '.planning', 'STATE.md')), before.planning);
});

test('baselineDirtyPaths tolerates seeded dirt but refuses NEW dirty paths and keeps agent-isolation', (t) => {
  const repoRoot = createRepository(t);
  // Dirty the tree the way a seeded local-mode clone is: a tracked edit plus untracked churn.
  fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'seeded dev-stack edit\n');
  fs.writeFileSync(path.join(repoRoot, 'untracked.env'), 'LOCAL=1\n');

  // The baseline is exactly what readDirtyPaths reports, so the boundary comparison is apples-to-apples.
  const baseline = readDirtyPaths(repoRoot);
  assert.deepEqual(baseline, ['tracked.txt', 'untracked.env']);

  // Committed mode (no baseline) refuses the dirty tree outright.
  assert.equal(inspectResumeBoundary(repoRoot).reason, 'dirty-working-tree');

  // Local mode with the seeded baseline tolerates it — nothing is new.
  assert.deepEqual(inspectResumeBoundary(repoRoot, { baselineDirtyPaths: new Set(baseline) }),
    { allowed: true, reason: null, paths: [] });

  // A NEW untracked file (not in the baseline) is refused, and only the novel path is reported.
  fs.writeFileSync(path.join(repoRoot, 'new-source.txt'), 'in-progress code\n');
  const refused = inspectResumeBoundary(repoRoot, { baselineDirtyPaths: new Set(baseline) });
  assert.equal(refused.reason, 'dirty-working-tree');
  assert.deepEqual(refused.paths, ['new-source.txt']);

  // Agent-branch isolation is still enforced even when the dirty tree is within baseline.
  const root = fs.realpathSync(repoRoot);
  const agent = new Map([
    ['rev-parse --show-toplevel', `${root}\n`],
    ['status --porcelain -z --untracked-files=all', ''], // clean, so the baseline check passes to agent logic
    ['rev-parse --abbrev-ref HEAD', 'agent-fixture\n'],
    ['rev-parse --git-common-dir', '.git\n'],
    ['worktree list --porcelain', `worktree ${root}\nHEAD 123\nbranch refs/heads/agent-fixture\n\n`],
  ]);
  const result = inspectResumeBoundary(repoRoot, {
    baselineDirtyPaths: new Set(),
    runGitImpl: (_cwd, args) => agent.get(args.join(' ')),
  });
  assert.equal(result.reason, 'agent-worktree-branch');
});

test('baselineDirtyPaths tolerates the relay\'s own .gsd runtime writes but still reports a genuine novel path', (t) => {
  const repoRoot = createRepository(t);
  // .gsd/ is deliberately NOT gitignored here: the relay's own runtime writes show up as untracked.
  fs.mkdirSync(path.join(repoRoot, '.gsd', 'gsd-relay-owner'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, '.gsd', 'gsd-relay-owner', 'owner.json'), '{}\n');
  fs.writeFileSync(path.join(repoRoot, '.gsd', 'gsd-relay-last-exit.json'), '{}\n');
  fs.writeFileSync(path.join(repoRoot, '.gsd', 'gsd-relay-seed-baseline.json'), '{}\n');
  assert.deepEqual(readDirtyPaths(repoRoot), [
    '.gsd/gsd-relay-last-exit.json', '.gsd/gsd-relay-owner/owner.json', '.gsd/gsd-relay-seed-baseline.json',
  ]);

  // Only relay runtime files are novel vs the (empty) seed: allowed.
  assert.deepEqual(inspectResumeBoundary(repoRoot, { baselineDirtyPaths: new Set() }),
    { allowed: true, reason: null, paths: [] });

  // A genuine novel path (and a non-relay .gsd file) is still refused, and only those are reported.
  fs.writeFileSync(path.join(repoRoot, 'src-new.ts'), 'work\n');
  fs.writeFileSync(path.join(repoRoot, '.gsd', 'other-tool.json'), '{}\n');
  const refused = inspectResumeBoundary(repoRoot, { baselineDirtyPaths: new Set() });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, 'dirty-working-tree');
  assert.deepEqual(refused.paths, ['.gsd/other-tool.json', 'src-new.ts']);
});

test('readDirtyPaths returns sorted porcelain paths and null on error', (t) => {
  const repoRoot = createRepository(t);
  assert.deepEqual(readDirtyPaths(repoRoot), []); // clean fixture
  fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'edit\n');
  fs.writeFileSync(path.join(repoRoot, 'b-untracked.txt'), 'x\n');
  assert.deepEqual(readDirtyPaths(repoRoot), ['b-untracked.txt', 'tracked.txt']);
  // A git failure (bad root) surfaces as null, which the orchestrator turns into FAIL_SAFE.
  assert.equal(readDirtyPaths(repoRoot, { runGitImpl: () => { throw new Error('git gone'); } }), null);
});

for (const [label, committedPath, dirtyPath] of [
  ['a clean commit outside .planning', 'tracked.txt', null],
  ['a .planning commit with dirty planning files', '.planning/STATE.md', '.planning/STATE.md'],
]) {
  test(`phase loop rejects apparent planning progress after ${label}`, async (t) => {
    const repoRoot = createRepository(t);
    const messages = [];
    let hasContext = false;

    const exitCode = await runPhaseLoop({
      repoRoot,
      once: true,
      readState: () => ({
        workRemaining: true, nextPhase: '6',
        phases: [{ id: '6', hasContext, plans: [], verificationStatus: 'missing', roadmapComplete: false, complete: false }],
      }),
      adapters: {
        claude() {
          fs.writeFileSync(path.join(repoRoot, committedPath), 'updated\n');
          git(repoRoot, ['add', committedPath]);
          git(repoRoot, ['commit', '-m', 'apparent context progress']);
          if (dirtyPath) fs.appendFileSync(path.join(repoRoot, dirtyPath), 'uncommitted progress\n');
          hasContext = true;
          return { exitCode: 0, lifecycle: { reaped: true } };
        },
      },
      stderr: { write: (message) => messages.push(message) },
    });

    assert.equal(exitCode, EXIT_CODES.FAIL_SAFE);
    assert.match(messages.join(''), /The new commit does not account for the public planning progress/);
  });
}
