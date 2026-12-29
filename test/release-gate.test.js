'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { verifyReleaseGates } = require('../release-gate.js');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const amendment = 'V1-QUOTA-SAFE-STOP-20261228';
const verdict = 'accepted-with-live-qualification-open';
const mandatory = ['phase-02', 'test-01', 'test-02', 'codex-01', 'codex-02-allowance', 'codex-03', 'codex-04', 'deterministic-quota-stop'];
const deferred = ['natural-codex', 'natural-claude'];

function uat(phase, tests, revised = false) {
  const rows = tests.map((name, index) => `### ${index + 1}. ${name}\n\nresult: [pass]`).join('\n\n');
  return `---\nphase: ${phase}\nstatus: complete\n${revised ? 'amendment: ' + amendment + '\n' : ''}---\n\n## Tests\n\n${rows}\n\n## Summary\n\ntotal: ${tests.length}\npassed: ${tests.length}\nissues: 0\npending: 0\nskipped: 0\nblocked: 0\n`;
}

function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-scope-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repoRoot = path.join(directory, 'repo');
  const evidenceDir = path.join(directory, 'evidence');
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(evidenceDir);
  const evidencePath = path.join(evidenceDir, 'manifest.json');
  const identity = { root: repoRoot, commit: 'a'.repeat(40), tree: 'b'.repeat(40), clean: true };
  const dispositions = Object.fromEntries([...mandatory, ...deferred].map((key) => {
    const status = mandatory.includes(key) ? 'accepted' : 'open';
    const raw = JSON.stringify({ fixture: key, status, evidence: 'synthetic control' });
    fs.writeFileSync(path.join(evidenceDir, key + '.json'), raw);
    return [key, { status, sha256: hash(raw) }];
  }));
  const verification = (phase, revised = false) => `---\nphase: ${phase}\nstatus: passed\n${revised ? 'amendment: ' + amendment + '\n' : ''}---\n`;
  const files = new Map(Object.entries({
    '02-VERIFICATION.md': verification('02-public-gsd-state-reader'),
    '08-VERIFICATION.md': verification('08-claude-self-test'),
    '08-UAT.md': uat('08-claude-self-test', ['Run the complete Claude self-test']),
    '09-V1-SAFETY-VERIFICATION.md': verification('09-real-codex-adapter', true),
    '09-V1-SAFETY-UAT.md': uat('09-real-codex-adapter', ['Run the live Codex self-test probes', 'Run one live Codex execute wave',
      'Verify deterministic quota classification and safe stopping'], true),
  }));
  const phases = ['2', '8', '9'].map(id => ({
    id, complete: true, verificationStatus: 'passed', roadmapComplete: true, remainingPlanCount: 0,
  }));
  const decision = { amendment, verdict, commit: identity.commit, tree: identity.tree,
    reviewer: 'independent synthetic fixture', dispositions: structuredClone(dispositions) };
  const manifest = { amendment, commit: identity.commit, tree: identity.tree, dispositions, independentReview: {} };
  function check(overrides = {}) {
    const review = JSON.stringify(decision);
    fs.writeFileSync(path.join(evidenceDir, 'independent-review.json'), review);
    manifest.independentReview.sha256 = hash(review);
    const body = JSON.stringify(manifest);
    fs.writeFileSync(evidencePath, body);
    return verifyReleaseGates({ repoRoot, readState: () => ({ phases }), identify: () => identity, evidencePath,
      approvedDigest: hash(body), readTracking: (_root, commit, file) => {
        assert.equal(commit, manifest.commit);
        return files.get(path.basename(file));
      }, readFile: (file, encoding) => files.get(path.basename(file)) ?? fs.readFileSync(file, encoding),
      ...overrides });
  }
  return { check, manifest, decision, identity, phases, files, evidenceDir };
}

test('accepts exact revised private evidence while both natural qualifications stay open', (t) => {
  assert.deepEqual(fixture(t).check(), { ok: true, reason: null });
});

test('fails closed on stale or mismatched identity, evidence bytes, owner digest, and independent outcome', (t) => {
  const cases = [
    f => { f.identity.clean = false; },
    f => { f.identity.tree = 'c'.repeat(40); },
    f => { f.manifest.amendment = 'old-amendment'; },
    f => { f.decision.commit = 'e'.repeat(40); },
    f => { f.decision.verdict = 'changes-required'; },
    f => { delete f.decision.dispositions['test-01']; },
    f => { f.decision.dispositions['codex-04'].sha256 = '0'.repeat(64); },
    f => { f.manifest.dispositions['natural-codex'].status = 'accepted'; },
    f => { f.manifest.dispositions['deterministic-quota-stop'].status = 'open'; },
    f => { fs.rmSync(path.join(f.evidenceDir, 'test-01.json')); },
    f => { fs.writeFileSync(path.join(f.evidenceDir, 'codex-04.json'), 'substitute'); },
  ];
  for (const mutate of cases) {
    const f = fixture(t);
    mutate(f);
    assert.equal(f.check().ok, false);
  }
  assert.equal(fixture(t).check({ approvedDigest: 'f'.repeat(64) }).ok, false);
});

test('preserves Phase 02 and Phase 08 closeout and requires revised Phase 09 records', (t) => {
  for (const phase of ['02', '08', '09-V1-SAFETY']) {
    const f = fixture(t);
    f.files.set(phase + '-VERIFICATION.md', '---\nstatus: pending\n---\n');
    assert.match(f.check().reason, /verification status is not passed/);
  }
  const f = fixture(t);
  f.phases[0].roadmapComplete = false;
  assert.match(f.check().reason, /Phase 02 public GSD state/);
  for (const [file, update] of [
    ['08-UAT.md', text => text.replace('result: [pass]', 'result: [pending]')],
    ['09-V1-SAFETY-UAT.md', text => text.replace('issues: 0', 'issues: 1')],
    ['09-V1-SAFETY-UAT.md', text => text.replace('Verify deterministic quota classification and safe stopping', 'Replay a naturally exhausted Codex subscription refusal')],
    ['09-V1-SAFETY-UAT.md', text => text.replace('total: 3', 'total: 4')],
  ]) {
    const changed = fixture(t);
    changed.files.set(file, update(changed.files.get(file)));
    assert.equal(changed.check().ok, false);
  }
});

test('rejects cross-phase substitutions and any amendment on original verification', (t) => {
  for (const phase of ['02', '08']) {
    for (const change of [text => text.replace(/phase: [^\n]+/, 'phase: substituted'),
      text => text.replace('status: passed\n', 'status: passed\namendment: substitute\n')]) {
      const f = fixture(t);
      const file = phase + '-VERIFICATION.md';
      f.files.set(file, change(f.files.get(file)));
      assert.match(f.check().reason, /different phase or release policy/);
    }
  }
  const f = fixture(t);
  const file = '09-V1-SAFETY-UAT.md';
  f.files.set(file, f.files.get(file).replace(amendment, 'substitute'));
  assert.match(f.check().reason, /different phase or release policy/);
});

test('fails closed if candidate identity changes while reading native tracking', (t) => {
  const f = fixture(t);
  let reads = 0;
  assert.match(f.check({ identify: () => ++reads === 1 ? f.identity : { ...f.identity, tree: 'c'.repeat(40) } }).reason,
    /Candidate or approved private requirement evidence/);
});

test('present historical evidence remains outstanding', () => {
  assert.match(verifyReleaseGates({ repoRoot: path.resolve(__dirname, '..') }).reason,
    /(?:Phase 02 verification|release gate evaluation failed)/);
});
