'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isRelayRuntimePath } = require('./runtime-state.js');

function blocked(reason, paths = []) {
  return Object.freeze({ allowed: false, reason, paths: Object.freeze(paths) });
}

function allowed() {
  return Object.freeze({ allowed: true, reason: null, paths: Object.freeze([]) });
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error('Git inspection failed');
  }
  return result.stdout;
}

function parsePorcelain(output) {
  if (typeof output !== 'string') return null;
  if (output === '') return [];
  const entries = output.split('\0');
  if (entries.pop() !== '') return null;
  const paths = [];
  for (const entry of entries) {
    if (entry.length < 4 || entry[2] !== ' ') return null;
    const dirtyPath = entry.slice(3);
    if (!dirtyPath) return null;
    paths.push(dirtyPath);
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') return null;
  }
  return paths.sort();
}

function agentBranch(branch) {
  return /^(?:agent-|worktree-agent-|worktree-wf_)/.test(branch);
}

function parseWorktrees(output, root, realpathImpl) {
  if (typeof output !== 'string' || !output.endsWith('\n\n')) return null;
  const records = output.slice(0, -2).split('\n\n');
  if (records.length === 0) return null;
  const seenPaths = new Set();
  const result = [];
  for (const record of records) {
    const fields = record.split('\n');
    if (!fields[0]?.startsWith('worktree ') || fields.some((field) => field === '')) return null;
    const worktreePath = fields[0].slice('worktree '.length);
    let canonicalPath;
    try {
      canonicalPath = realpathImpl(path.resolve(worktreePath));
    } catch {
      return null;
    }
    if (seenPaths.has(canonicalPath)) return null;
    seenPaths.add(canonicalPath);
    const branchField = fields.find((field) => field.startsWith('branch '));
    if (!fields.some((field) => field.startsWith('HEAD ')) || !branchField ||
      fields.slice(1).some((field) => !/^(?:HEAD |branch )/.test(field))) return null;
    const branch = branchField.slice('branch '.length);
    if (!branch.startsWith('refs/heads/')) return null;
    result.push({ path: canonicalPath, branch: branch.slice('refs/heads/'.length) });
  }
  return result.some((record) => record.path === root) ? result : null;
}

// Read the working tree's dirty paths with the SAME command and parser the boundary uses, so a
// baseline captured here is directly comparable to what inspectResumeBoundary sees later. Returns a
// sorted path array, [] when clean, or null on a malformed/rename status or any git error.
function readDirtyPaths(repoRoot, { runGitImpl = runGit, realpathImpl = fs.realpathSync } = {}) {
  let root;
  try {
    root = realpathImpl(path.resolve(repoRoot));
  } catch {
    return null;
  }
  try {
    return parsePorcelain(runGitImpl(root, ['status', '--porcelain', '-z', '--untracked-files=all']));
  } catch {
    return null;
  }
}

function inspectResumeBoundary(repoRoot, { runGitImpl = runGit, realpathImpl = fs.realpathSync, baselineDirtyPaths = null } = {}) {
  let root;
  try {
    if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) return blocked('invalid-root');
    root = realpathImpl(path.resolve(repoRoot));
    if (!fs.statSync(root).isDirectory()) return blocked('invalid-root');
  } catch {
    return blocked('invalid-root');
  }

  try {
    const topLevel = runGitImpl(root, ['rev-parse', '--show-toplevel']);
    if (typeof topLevel !== 'string' || path.resolve(topLevel.trim()) !== root) return blocked('root-mismatch');
    const dirtyPaths = parsePorcelain(runGitImpl(root, ['status', '--porcelain', '-z', '--untracked-files=all']));
    if (dirtyPaths === null) return blocked('malformed-status');
    if (baselineDirtyPaths) {
      // Local-planning mode: the relay runs on a deliberately dirty clone (a seeded dev stack, a
      // gitignored .planning tree, untracked markers like .env.worktree). Tolerate every path that
      // was already dirty when the run began, but still refuse any NEW dirty path — tracked OR
      // untracked — since new uncommitted work on a no-progress failover is exactly the "dirty tree
      // with no progress" AGENTS.md says a human must resolve. The baseline is a Set of paths from
      // readDirtyPaths (identical command/parser), captured once at loop start.
      const baseline = baselineDirtyPaths instanceof Set ? baselineDirtyPaths : new Set(baselineDirtyPaths);
      // The relay's own .gsd/ runtime writes (owner, last-exit, seed) are never user work, so they are
      // excluded even when .gsd/ is not gitignored; any other novel path still refuses.
      const novel = dirtyPaths.filter((dirtyPath) => !baseline.has(dirtyPath) && !isRelayRuntimePath(dirtyPath));
      if (novel.length > 0) return blocked('dirty-working-tree', novel);
    } else if (dirtyPaths.length > 0) {
      return blocked('dirty-working-tree', dirtyPaths);
    }

    const branch = runGitImpl(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const commonDir = runGitImpl(root, ['rev-parse', '--git-common-dir']).trim();
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || !commonDir || commonDir.includes('\0')) return blocked('malformed-git-evidence');
    try {
      if (!fs.statSync(realpathImpl(path.resolve(root, commonDir))).isDirectory()) return blocked('malformed-git-evidence');
    } catch {
      return blocked('malformed-git-evidence');
    }
    if (agentBranch(branch)) return blocked('agent-worktree-branch');

    const worktrees = parseWorktrees(runGitImpl(root, ['worktree', 'list', '--porcelain']), root, realpathImpl);
    if (worktrees === null) return blocked('malformed-worktree-evidence');
    const current = worktrees.find((record) => record.path === root);
    if (!current || current.branch !== branch) return blocked('worktree-identity-mismatch');
    const residualAgents = worktrees.filter((record) => record.path !== root && agentBranch(record.branch)).map((record) => record.path).sort();
    return residualAgents.length === 0 ? allowed() : blocked('residual-agent-worktree', residualAgents);
  } catch {
    return blocked('git-inspection-failed');
  }
}

function assertResumeBoundary(repoRoot, dependencies) {
  const result = inspectResumeBoundary(repoRoot, dependencies);
  if (!result.allowed) {
    const error = new Error(`Resume boundary blocked: ${result.reason}`);
    error.code = 'RESUME_BOUNDARY_BLOCKED';
    error.result = result;
    throw error;
  }
  return result;
}

module.exports = { inspectResumeBoundary, assertResumeBoundary, readDirtyPaths };
