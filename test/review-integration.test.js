'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const gate = require('../review-prototype.js');
const { main } = require('../bin/gsd-relay.js');
const { digest } = require('../review-wave.js');
const { readGsdState, readPhasePlanIndex } = require('../gsd.js');
const { acceptedRef, acceptanceDecision, reviewPacket, promote, resumePromoted } = require('../review-integration.js');
const { runIsolatedReviewerFixture } = require('../review-isolation.js');

const kind = 'offline-synthetic';
const schema = 1;
const subject = 'feat(01-01): native integration fixture';
const requirements = '# Requirements\n\n- [ ] **CRG-09**: Retain the approved tree.\n';
const actor = (runtime, label) => ({ actor: label, session: label + '-session', runtime, model: 'fixture', effort: 'fixture' });
const author = actor('codex', 'implementation');

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trimEnd();
}

function fixture(t, flavor = 'ordinary') {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-integration-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dir = (name) => { const result = path.join(parent, name); fs.mkdirSync(result, { mode: 0o700 }); return result; };
  const source = dir('source');
  const journal = dir('journal');
  const target = path.join(parent, 'target');
  const write = (name, data) => {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  git(source, 'init', '-q', '-b', 'relay-review-prototype');
  git(source, 'config', 'user.name', 'Offline Fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid');
  write('feature.txt', 'base\n');
  write('.gitignore', '.planning/\n.gsd/\n');
  if (flavor === 'filters') write('.gitattributes', 'feature.txt text eol=crlf\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Baseline');
  write('previous.txt', 'previously accepted\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Previous accepted content');
  const base = git(source, 'rev-parse', 'HEAD');
  git(parent, 'clone', '-q', '--no-local', '--', source, target);
  git(target, 'remote', 'remove', 'origin');
  git(target, 'update-ref', acceptedRef, base);
  git(target, 'checkout', '-qb', 'unrelated');
  fs.writeFileSync(path.join(target, 'unrelated.txt'), 'unrelated work\n');
  write('.planning/config.json', '{"commit_docs":false}\n');
  write('.planning/REQUIREMENTS.md', requirements);
  write('.planning/ROADMAP.md', '# Roadmap\n\n## Phases\n- [ ] **Phase 1: Fixture**\n\n## Phase Details\n### Phase 1: Fixture\n\n**Goal:** Prove an isolated handoff.\n');
  write('.planning/STATE.md', '---\ncurrent_phase: "01"\nstatus: executing\n---\n\n# Project State\n');
  write('.planning/phases/01-fixture/01-CONTEXT.md', '# Context\n');
  const first = flavor === 'checkpoint' ? 'checkpoint:human-verify' : 'auto';
  write('.planning/phases/01-fixture/01-01-PLAN.md', '---\nphase: "01"\nwave: 1\ndepends_on: []\nautonomous: ' +
    (flavor !== 'checkpoint') + '\n---\n\n<tasks><task type="' + first + '"><name>First</name></task></tasks>\n');
  if (flavor !== 'final') {
    write('.planning/phases/01-fixture/01-02-PLAN.md', '---\nphase: "01"\nwave: 2\ndepends_on: ["01-01"]\nautonomous: true\n---\n\n# Dependent\n');
  }
  const spec = { base, phase: '1', wave: 1, allowedPaths: ['feature.txt'], requirements: ['CRG-09'],
    check: { id: 'fixture-check', recipeDigest: digest('fixture recipe') }, implementationRuntime: 'codex', reviewerRuntime: 'claude', owner: 'owner' };
  const summary = '.planning/phases/01-fixture/01-01-SUMMARY.md';
  return { parent, source, journal, target, base, spec, summary, write, dir };
}

async function execute(f, value, implementer = author, claimedCount = 1) {
  const complete = await gate.execute(f.journal, implementer, (request) => {
    const index = readPhasePlanIndex(f.source, request.phase);
    assert.deepEqual(request.args, [f.spec.phase, '--wave', '1']);
    assert.deepEqual(index.ready_plans, ['01-01']);
    assert.equal(index.plans.find(({ id }) => id === '01-02').ready, false);
    f.write('feature.txt', value);
    git(f.source, 'add', 'feature.txt');
    git(f.source, 'commit', '-qm', subject);
    const tip = git(f.source, 'rev-parse', 'HEAD');
    f.write(f.summary, '---\nstatus: complete\nplan_head_before: ' + f.base + '\nplan_head_after: ' + tip + '\ncommits: ' + claimedCount + '\n---\n');
    return { kind, settled: true, exitCode: 0 };
  });
  gate.recordTests(f.journal, { schema, kind, snapshot: complete.candidate.snapshot, check: f.spec.check.id,
    recipeDigest: f.spec.check.recipeDigest, exitCode: 0, output: 'Synthetic check passed' });
  return complete.candidate;
}

function receipt(f, label = 'reviewer', overrides = {}) {
  const record = gate.status(f.journal);
  return { schema, kind, id: label + '-receipt', snapshot: record.candidate.snapshot, tests: record.tests.id,
    reviewer: actor('claude', label), requirements: f.spec.requirements, verdict: 'PASS', findings: [], resolutions: [], ...overrides };
}

function accept(f, options = {}) {
  const review = receipt(f, options.label, options.overrides);
  gate.review(f.journal, review);
  gate.approve(f.journal, { schema, kind, decision: 'approve', owner: 'owner', snapshot: review.snapshot, receipt: review.id });
}

const installedTools = [
  path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'gsd-core/bin/gsd-tools.cjs'),
  path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'gsd-core/bin/gsd-tools.cjs'),
];

test('native GSD state/check commands and local Git promotion retain the reviewed range and select the next wave', async (t) => {
  const f = fixture(t);
  f.spec.phase = '01';
  gate.enroll(f.source, f.journal, f.spec);
  const snapshot = await execute(f, 'reviewed bytes\n');
  const afterWave = readPhasePlanIndex(f.source, '1');
  assert.deepEqual(afterWave.ready_plans, ['01-02']);
  assert.equal(readGsdState(f.source).phases[0].roadmapComplete, false);
  assert.throws(() => promote(f.journal, f.target), /approval/);
  assert.equal(git(f.target, 'rev-parse', acceptedRef), f.base);
  assert.throws(() => gate.review(f.journal, 'PASS'), /receipt/);
  assert.throws(() => gate.review(f.journal, receipt(f, 'wrong', { snapshot: 'outdated' })), /receipt/);
  accept(f);
  const completed = promote(f.journal, f.target);
  assert.equal(completed.tree, snapshot.tree);
  assert.equal(completed.tip, snapshot.tip);
  assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.base);
  assert.equal(fs.readFileSync(path.join(f.target, 'unrelated.txt'), 'utf8'), 'unrelated work\n');
  assert.equal(git(f.target, 'show', acceptedRef + ':previous.txt'), 'previously accepted');
  for (const [index, gsdToolsPath] of installedTools.entries()) {
    const checkout = f.dir('continuation-' + index);
    const resume = resumePromoted(f.journal, checkout, { gsdToolsPath });
    assert.equal(resume.state.phases[0].plans.find(({ id }) => id === '01-01').hasSummary, true);
    assert.equal(resume.step.phase, '1');
    assert.equal(resume.step.wave, 2);
    assert.equal(resume.dispatch, 'disabled');
    assert.equal(await main(['run'], { cwd: checkout, runLoop: assert.fail, stderr: { write() {} } }), 3);
  }
  await assert.rejects(gate.execute(f.journal, actor('codex', 'new'), assert.fail), /ineligible/);
});

test('rejected commits stay quarantined and a killed promotion controller reconciles the exact ref once', async (t) => {
  const f = fixture(t);
  gate.enroll(f.source, f.journal, f.spec);
  const rejected = await execute(f, 'bad\n');
  gate.review(f.journal, receipt(f, 'cold-1', {
    verdict: 'CHANGES_REQUIRED', findings: [{ id: 'defect', path: 'feature.txt', detail: 'The bytes are wrong' }],
  }));
  assert.throws(() => promote(f.journal, f.target), /candidate|approval/);
  assert.equal(git(f.target, 'rev-parse', acceptedRef), f.base);
  git(f.source, 'reset', '--hard', f.base);
  fs.unlinkSync(path.join(f.source, f.summary));
  const clean = await execute(f, 'fixed\n', actor('codex', 'remediation'));
  assert.throws(() => gate.review(f.journal, receipt(f, 'mixed', {
    reviewer: { ...actor('claude', 'implementation'), session: 'fresh-as-claude' },
  })), /non-independent/);
  accept(f, { label: 'cold-2', overrides: { resolutions: [{ id: 'defect', detail: 'Fixed in the rebuilt range' }] } });
  const script = 'require(' + JSON.stringify(require.resolve('../review-integration.js')) +
    ').promote(process.argv[1],process.argv[2],{afterRef(){process.exit(93)}})';
  const child = spawnSync(process.execPath, ['-e', script, f.journal, f.target], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, 93, child.stderr);
  assert.equal(git(f.target, 'rev-parse', acceptedRef), clean.tip);
  assert.throws(() => resumePromoted(f.journal, f.dir('incomplete')), /complete promotion receipt/);
  fs.linkSync(path.join(f.journal, 'promotion-intent.json'), path.join(f.journal, '12345678-1234-1234-1234-123456789012.tmp'));
  fs.renameSync(f.source, path.join(f.parent, 'retired-source'));
  const recovered = promote(f.journal, f.target);
  assert.deepEqual(promote(f.journal, f.target), recovered);
  assert.equal(git(f.target, 'rev-list', f.base + '..' + acceptedRef), clean.tip);
  const obsolete = spawnSync('git', ['cat-file', '-e', rejected.tip], { cwd: f.target, stdio: 'ignore' });
  assert.notEqual(obsolete.status, 0);
  git(f.target, 'update-ref', acceptedRef, f.base);
  assert.throws(() => promote(f.journal, f.target), /Completed promotion evidence or ref changed/);
  assert.equal(git(f.target, 'rev-parse', acceptedRef), f.base);
});

test('changed source or destination and malformed native evidence fail before authoritative acceptance', async (t) => {
  for (const change of ['ref', 'checkout', 'gsd', 'symbolic', 'child-ref']) {
    const f = fixture(t);
    gate.enroll(f.source, f.journal, f.spec);
    await execute(f, 'reviewed\n', author, change === 'gsd' ? 2 : 1);
    const accepted = gate.status(f.journal).candidate;
    accept(f);
    if (change === 'ref') git(f.target, 'update-ref', acceptedRef, f.base + '^');
    if (change === 'checkout') f.write('feature.txt', 'tampered\n');
    if (change === 'symbolic') git(f.target, 'symbolic-ref', acceptedRef, 'refs/heads/unrelated');
    if (change === 'child-ref') {
      git(f.target, 'update-ref', '-d', acceptedRef);
      git(f.target, 'update-ref', acceptedRef + '/child', f.base);
    }
    assert.throws(() => promote(f.journal, f.target), /base moved|uncommitted|stale|summary commit evidence|direct accepted ref/);
    const observedRef = change === 'child-ref' ? acceptedRef + '/child' : acceptedRef;
    assert.notEqual(git(f.target, 'rev-parse', observedRef), accepted.tip);
    assert.equal(git(f.target, 'rev-parse', 'HEAD'), f.base);
  }
});

test('resume detects Git checkout conversion instead of treating commit identity as working bytes', async (t) => {
  const f = fixture(t, 'filters');
  gate.enroll(f.source, f.journal, f.spec);
  await execute(f, 'reviewed LF\n');
  accept(f);
  promote(f.journal, f.target);
  const checkout = f.dir('filtered');
  assert.throws(() => resumePromoted(f.journal, checkout), /bytes differ/);
  assert.equal(fs.readFileSync(path.join(checkout, 'feature.txt'), 'utf8'), 'reviewed LF\r\n');
  assert.equal(await main(['run'], { cwd: checkout, runLoop: assert.fail, stderr: { write() {} } }), 3);
});

test('native plan index and gate preflight refuse final and human-checkpoint wave inputs', (t) => {
  for (const flavor of ['final', 'checkpoint']) {
    const f = fixture(t, flavor);
    const index = readPhasePlanIndex(f.source, '1');
    assert.equal(index.has_checkpoints, flavor === 'checkpoint');
    assert.throws(() => gate.enroll(f.source, f.journal, f.spec), /non-final|checkpoint/);
    assert.equal(git(f.target, 'rev-parse', acceptedRef), f.base);
  }
});

test('explicit autonomous acceptance policy keeps review, owner approval, cycle cap and human checkpoints distinct', () => {
  const valid = { verdict: 'PASS', checksPassed: true, humanCheckpointPending: false, completedCycles: 1 };
  const automatic = { schema: 1, afterPass: 'automatic', maxCycles: 3 };
  const owner = { ...automatic, afterPass: 'owner' };
  assert.equal(acceptanceDecision(automatic, valid), 'ELIGIBLE');
  assert.equal(acceptanceDecision(owner, valid), 'OWNER_PENDING');
  assert.equal(acceptanceDecision(owner, { ...valid, ownerApproved: true }), 'ELIGIBLE');
  assert.equal(acceptanceDecision(owner, { ...valid, humanCheckpointPending: true, ownerApproved: true }), 'HUMAN_CHECKPOINT');
  assert.equal(acceptanceDecision(automatic, { ...valid, checksPassed: false }), 'CHECKS_REQUIRED');
  assert.equal(acceptanceDecision(automatic, { ...valid, verdict: 'CHANGES_REQUIRED', completedCycles: 3 }), 'ESCALATE');
  assert.equal(acceptanceDecision(automatic, { ...valid, verdict: 'INCONCLUSIVE', ownerApproved: true }), 'REVIEW_REQUIRED');
  assert.throws(() => acceptanceDecision({}, valid), /Explicit acceptance policy/);
});

test('review packet reads exact Git blob and original requirements and withholds a stale candidate', async (t) => {
  const f = fixture(t);
  gate.enroll(f.source, f.journal, f.spec);
  const candidate = await execute(f, 'reviewed packet\n');
  const packet = f.dir('packet');
  const manifest = reviewPacket(f.journal, packet);
  assert.equal(manifest.candidate.snapshot, candidate.snapshot);
  assert.equal(digest(fs.readFileSync(path.join(packet, 'REQUIREMENTS.md'))), candidate.requirements);
  assert.equal(fs.readFileSync(path.join(packet, 'source/feature.txt'), 'utf8'), 'reviewed packet\n');
  assert.equal(fs.existsSync(path.join(packet, 'source/.git')), false);
  f.write('.planning/REQUIREMENTS.md', 'modified\n');
  assert.throws(() => reviewPacket(f.journal, f.dir('stale')), /Planning input|stale/);
});

test('actual Bubblewrap reviewer is read-only with no host checkout or shared network', {
  skip: process.env.GSD_RELAY_OS_ISOLATION_TEST !== '1' ? 'opt in to the host Linux namespace smoke' : false,
}, async (t) => {
  const f = fixture(t);
  gate.enroll(f.source, f.journal, f.spec);
  await execute(f, 'reviewed bytes\n');
  const original = fs.readFileSync(path.join(f.source, 'feature.txt'), 'utf8');
  const mode = fs.readlinkSync('/proc/self/ns/net');
  const proof = runIsolatedReviewerFixture(f.journal, `
    set -eu
    test "\$(cat source/feature.txt)" = 'reviewed bytes'
    grep -q CRG-09 REQUIREMENTS.md
    test ! -e '${f.source}'
    test ! -e /etc/passwd
    test ! -e /review/source/.git
    test -z "\${SSH_AUTH_SOCK-}\${OPENAI_API_KEY-}\${ANTHROPIC_API_KEY-}"
    if (printf overwrite > /review/source/feature.txt) 2>/dev/null; then exit 11; fi
    if git -C /review/source commit -m forbidden 2>/dev/null; then exit 12; fi
    if git -C /review/source push '${f.target}' HEAD 2>/dev/null; then exit 13; fi
    if mkdir /tmp 2>/dev/null; then exit 14; fi
    test "\$(readlink /proc/self/ns/net)" != '${mode}'
    printf 'isolated'
  `);
  assert.equal(proof.stdout, 'isolated');
  assert.equal(fs.readFileSync(path.join(f.source, 'feature.txt'), 'utf8'), original);
  assert.equal(git(f.target, 'rev-parse', acceptedRef), f.base);
  assert.equal(gate.status(f.journal).state, 'REVIEW_PENDING');
});
