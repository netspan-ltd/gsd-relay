'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readGsdState } = require('./gsd.js');
const { verifySourceFiles } = require('./review-prototype.js');
const { git, gitText } = require('./review-integration.js');

const AMENDMENT = 'V1-QUOTA-SAFE-STOP-20261228';
const rows = Object.freeze({
  'phase-02': 'accepted', 'test-01': 'accepted', 'test-02': 'accepted', 'codex-01': 'accepted',
  'codex-02-allowance': 'accepted', 'codex-03': 'accepted', 'codex-04': 'accepted',
  'deterministic-quota-stop': 'accepted', 'natural-codex': 'open', 'natural-claude': 'open',
});
const hex = /^[0-9a-f]{64}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const PHASES = Object.freeze([
  Object.freeze({ id: '2', label: '02', slug: '02-public-gsd-state-reader' }),
  Object.freeze({ id: '8', label: '08', slug: '08-claude-self-test', count: 1, tests: ['Run the complete Claude self-test'] }),
  Object.freeze({
    id: '9', label: '09', slug: '09-real-codex-adapter', revised: true, count: 3,
    tests: ['Run the live Codex self-test probes', 'Run one live Codex execute wave', 'Verify deterministic quota classification and safe stopping'],
  }),
]);

function failure(reason) {
  return { ok: false, reason };
}

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  const values = Object.create(null);
  for (const line of match[1].split(/\r?\n/)) {
    const entry = /^([a-z_]+):\s*(\S.*?)\s*$/.exec(line);
    if (!entry || Object.hasOwn(values, entry[1])) return null;
    values[entry[1]] = entry[2].replace(/^['"]|['"]$/g, '');
  }
  return values;
}

function section(text, name) {
  const heading = new RegExp(`^## ${name}\\s*$`, 'm').exec(text);
  if (!heading) return null;
  const start = heading.index + heading[0].length;
  const nextHeading = /^## /gm;
  nextHeading.lastIndex = start;
  const end = nextHeading.exec(text)?.index ?? text.length;
  return text.slice(start, end);
}

function parseUat(text, phase) {
  const meta = frontmatter(text);
  if (meta?.status !== 'complete') return failure(`Phase ${phase.label} UAT status is not complete`);
  if (!matchesTrackingPolicy(meta, phase)) return failure(`Phase ${phase.label} UAT uses a different phase or release policy`);
  const tests = section(text, 'Tests');
  const summary = section(text, 'Summary');
  if (tests === null || summary === null) return failure(`Phase ${phase.label} UAT is missing required sections`);
  const headings = [...tests.matchAll(/^### (\d+)\. (.+)\s*$/gm)];
  if (headings.length !== phase.count || headings.some((item, index) => Number(item[1]) !== index + 1 || item[2] !== phase.tests[index])) {
    return failure(`Phase ${phase.label} UAT test rows do not match the applicable checks`);
  }
  for (let index = 0; index < headings.length; index++) {
    const start = headings[index].index + headings[index][0].length;
    const end = index + 1 < headings.length ? headings[index + 1].index : tests.length;
    const results = [...tests.slice(start, end).matchAll(/^result:\s*\[(.+)]\s*$/gm)];
    if (results.length !== 1 || !/^(?:pass|passed)$/.test(results[0][1])) {
      return failure(`Phase ${phase.label} UAT has a non-passing required test result`);
    }
  }
  const expected = { total: phase.count, passed: phase.count, issues: 0, pending: 0, skipped: 0, blocked: 0 };
  for (const [key, value] of Object.entries(expected)) {
    const rows = [...summary.matchAll(new RegExp(`^${key}:\\s*(\\d+)\\s*$`, 'gm'))];
    if (rows.length !== 1 || Number(rows[0][1]) !== value) return failure(`Phase ${phase.label} UAT summary is incomplete`);
  }
  return { ok: true, reason: null };
}

function matchesTrackingPolicy(meta, phase) {
  return meta.phase === phase.slug && meta.amendment === (phase.revised ? AMENDMENT : undefined);
}

function readBoundTracking(root, commit, file) {
  try {
    return git(root, 'show', commit + ':' + path.relative(root, file)).toString('utf8');
  } catch {
    return '';
  }
}

function gitIdentity(root) {
  const readGit = (...args) => gitText(root, ...args);
  root = fs.realpathSync(root);
  if (readGit('rev-parse', '--show-toplevel') !== root) throw new Error('Expected checkout root');
  const commit = readGit('rev-parse', 'HEAD');
  const tree = readGit('rev-parse', commit + '^{tree}');
  verifySourceFiles(root, { trackedPlanning: true });
  const clean = readGit('--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all') === '' &&
    readGit('rev-parse', 'HEAD') === commit;
  return { root, commit, tree, clean };
}

function validPrivateEvidence(root, evidencePath, approvedDigest, readFile, identity) {
  if (!path.isAbsolute(evidencePath ?? '') || !hex.test(approvedDigest ?? '')) return false;
  const directory = path.dirname(evidencePath);
  root = identity.root ?? root;
  // The operator supplies the independently approved manifest digest. Keep the
  // private evidence outside the release checkout and require regular files.
  if (directory === root || directory.startsWith(root + path.sep) ||
      fs.realpathSync(directory) !== directory) return false;
  const read = file => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2_097_152) throw new Error('Invalid evidence file');
    return readFile(file);
  };
  const raw = read(evidencePath);
  if (sha256(raw) !== approvedDigest) return false;
  const evidence = JSON.parse(raw);
  if (evidence.amendment !== AMENDMENT || !identity.clean ||
      !/^[0-9a-f]{40}$/.test(identity.commit) || !/^[0-9a-f]{40}$/.test(identity.tree) ||
      evidence.commit !== identity.commit || evidence.tree !== identity.tree ||
      Object.keys(evidence.dispositions ?? {}).sort().join() !== Object.keys(rows).sort().join()) return false;
  const review = evidence.independentReview;
  if (!hex.test(review?.sha256 ?? '')) return false;
  const reviewBytes = read(path.join(directory, 'independent-review.json'));
  if (sha256(reviewBytes) !== review.sha256) return false;
  const decision = JSON.parse(reviewBytes);
  if (decision.amendment !== AMENDMENT || decision.commit !== identity.commit || decision.tree !== identity.tree ||
      decision.verdict !== 'accepted-with-live-qualification-open' ||
      typeof decision.reviewer !== 'string' || !decision.reviewer.trim() ||
      Object.keys(decision.dispositions ?? {}).sort().join() !== Object.keys(rows).sort().join()) return false;
  for (const [key, expected] of Object.entries(rows)) {
    const row = evidence.dispositions[key];
    if (row?.status !== expected || !hex.test(row.sha256 ?? '') ||
        decision.dispositions[key]?.status !== expected || decision.dispositions[key]?.sha256 !== row.sha256 ||
        sha256(read(path.join(directory, key + '.json'))) !== row.sha256) return false;
  }
  return true;
}

function verifyReleaseGates({ repoRoot, readState = readGsdState, readFile = fs.readFileSync,
  identify = gitIdentity, readTracking = readBoundTracking, evidencePath, approvedDigest } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return failure('release gate requires a repository root');
  try {
    const initialIdentity = evidencePath ? identify(repoRoot) : null;
    if (initialIdentity && (!initialIdentity.clean || !/^[0-9a-f]{40}$/.test(initialIdentity.commit))) {
      return failure('The release candidate checkout is not verified');
    }
    // Read decisive verification and UAT records from the pinned commit. Native
    // GSD still checks the live state, bracketed by raw-tree verification.
    const readRecord = file => initialIdentity ? readTracking(repoRoot, initialIdentity.commit, file) : readFile(file, 'utf8');
    for (const phase of PHASES) {
      const directory = path.join(repoRoot, '.planning', 'phases', phase.slug);
      const prefix = phase.label + (phase.revised ? '-V1-SAFETY' : '');
      let verification;
      try {
        verification = frontmatter(readRecord(path.join(directory, prefix + '-VERIFICATION.md')));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (verification?.status !== 'passed') return failure(`Phase ${phase.label} verification status is not passed`);
      if (!matchesTrackingPolicy(verification, phase)) return failure(`Phase ${phase.label} verification uses a different phase or release policy`);
      if (phase.tests) {
        const uat = parseUat(readRecord(path.join(directory, prefix + '-UAT.md')), phase);
        if (!uat.ok) return uat;
      }
    }
    const state = readState(repoRoot);
    if (!Array.isArray(state?.phases)) return failure('public GSD state is invalid');
    for (const phase of PHASES) {
      const publicPhase = state.phases.find((candidate) => candidate?.id === phase.id);
      if (!publicPhase || publicPhase.complete !== true || publicPhase.verificationStatus !== 'passed' ||
          publicPhase.roadmapComplete !== true || publicPhase.remainingPlanCount !== 0) {
        return failure(`Phase ${phase.label} public GSD state is incomplete`);
      }
    }
    if (!initialIdentity) return failure('Approved private requirement evidence is missing');
    const identity = identify(repoRoot);
    if (initialIdentity.commit !== identity.commit || initialIdentity.tree !== identity.tree || !validPrivateEvidence(path.resolve(repoRoot), evidencePath, approvedDigest, readFile, identity)) {
      return failure('Candidate or approved private requirement evidence is missing or mismatched');
    }
    return { ok: true, reason: null };
  } catch {
    return failure('release gate evaluation failed');
  }
}

if (require.main === module) {
  const [evidencePath, approvedDigest, ...extra] = process.argv.slice(2);
  const result = extra.length ? failure('Expected a private evidence manifest and approved SHA-256') :
    verifyReleaseGates({ repoRoot: process.cwd(), evidencePath, approvedDigest });
  if (!result.ok) {
    process.stderr.write(`Release gate blocked: ${result.reason}\n`);
    process.exitCode = 1;
  }
}

module.exports = { verifyReleaseGates };
