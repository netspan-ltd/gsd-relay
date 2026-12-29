'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main } = require('../bin/gsd-relay.js');
const gate = require('../review-prototype.js');
const { digest } = require('../review-wave.js');

const kind = 'offline-synthetic';
const author = (suffix = '1') => ({ actor: 'implementer', session: 'implementation-' + suffix, runtime: 'codex', model: 'fixture-model', effort: 'fixture-effort' });
const reviewer = (suffix = '1') => ({ actor: 'reviewer', session: 'review-' + suffix, runtime: 'claude', model: 'fixture-model', effort: 'fixture-effort' });
const done = { kind, settled: true, exitCode: 0 };

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trimEnd();
}

function fixture(t, { final = false, checkpoint = false, tracer = false } = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-review-prototype-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = fs.realpathSync(parent) + '/checkout';
  const journal = fs.realpathSync(parent) + '/journal';
  fs.mkdirSync(root);
  fs.mkdirSync(journal, { mode: 0o700 });
  git(root, 'init', '-q', '-b', 'relay-review-prototype');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  const write = (name, value) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  write('.gitignore', '.planning/\n.gsd/\n');
  write('feature.txt', 'base\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'Base');
  const base = git(root, 'rev-parse', 'HEAD');
  write('.planning/config.json', '{"commit_docs":false}\n');
  write('.planning/REQUIREMENTS.md', '# Requirements\n\n- [ ] **CRG-02**: Demonstrate one bounded wave.\n');
  write('.planning/ROADMAP.md', '# Roadmap\n\n## Phases\n- [ ] **Phase 1: Fixture**\n\n## Phase Details\n### Phase 1: Fixture\n\n**Goal:** Exercise a bounded wave.\n');
  write('.planning/STATE.md', '---\ncurrent_phase: "01"\nstatus: executing\n---\n\n# Project State\n');
  write('.planning/phases/01-fixture/01-CONTEXT.md', '# Context\n');
  write('.planning/phases/01-fixture/01-01-PLAN.md', '---\nphase: "01"\nplan: "01"\nwave: 1\ndepends_on: []\nautonomous: ' +
    (!checkpoint) + '\n---\n\n# First\n<tasks><task type="' + (checkpoint ? 'checkpoint:human-verify' : tracer ? 'tracer' : 'auto') + '"><name>First</name></task></tasks>\n');
  if (!final) write('.planning/phases/01-fixture/01-02-PLAN.md', '---\nphase: "01"\nplan: "02"\nwave: 2\ndepends_on: ["01-01"]\nautonomous: true\n---\n\n# Dependent\n');
  const spec = { base, phase: '1', wave: 1, allowedPaths: ['feature.txt', 'added.txt'], requirements: ['CRG-02'],
    check: { id: 'fixture-check', recipeDigest: digest('fixture recipe') }, implementationRuntime: 'codex', reviewerRuntime: 'claude', owner: 'owner' };
  const commit = (name, data) => {
    write(name, data);
    git(root, 'add', '--', name);
    git(root, 'commit', '-qm', 'Provisional fixture');
  };
  const summary = (plan = '01-01') => write('.planning/phases/01-fixture/' + plan + '-SUMMARY.md', '---\nstatus: complete\n---\n\n# Summary\n');
  const reset = () => {
    git(root, 'reset', '--hard', base);
    fs.unlinkSync(path.join(root, '.planning/phases/01-fixture/01-01-SUMMARY.md'));
  };
  return { root, journal, spec, base, commit, summary, reset, write };
}

function testEvidence(f) {
  const state = gate.status(f.journal);
  return { schema: 1, kind, snapshot: state.candidate.snapshot, check: f.spec.check.id, recipeDigest: f.spec.check.recipeDigest,
    exitCode: 0, output: 'fixture verification passed' };
}

function receipt(f, suffix = '1', overrides = {}) {
  const state = gate.status(f.journal);
  return { schema: 1, kind, id: 'review-receipt-' + suffix, snapshot: state.candidate.snapshot, tests: state.tests.id,
    reviewer: reviewer(suffix), verdict: 'PASS', requirements: f.spec.requirements, findings: [], resolutions: [], ...overrides };
}

function ownerApproval(f) {
  const state = gate.status(f.journal);
  return { schema: 1, kind, decision: 'approve', owner: 'owner', snapshot: state.candidate.snapshot, receipt: state.reviews.at(-1).id };
}

async function candidate(f, suffix) {
  await gate.execute(f.journal, author(suffix), (request) => {
    assert.deepEqual(request.args, ['1', '--wave', '1']);
    assert.equal(request.command, 'execute-phase');
    f.commit('feature.txt', 'reviewed change ' + suffix + '\n');
    f.summary();
    return done;
  });
  gate.recordTests(f.journal, testEvidence(f));
}

test('CRG-01/02/03/05/06: one non-final wave, evidence-bound cold review and independent owner approval', async (t) => {
  const f = fixture(t);
  gate.enroll(f.root, f.journal, f.spec);
  let release;
  const paused = new Promise((resolve) => { release = resolve; });
  const execution = gate.execute(f.journal, author(), async (request) => {
    assert.deepEqual(request.args, ['1', '--wave', '1']);
    await paused;
    f.commit('added.txt', 'new file\n');
    f.commit('feature.txt', 'updated\n');
    f.summary();
    return done;
  });
  t.after(release);
  assert.equal(gate.status(f.journal).state, 'EXECUTING');
  await assert.rejects(gate.execute(f.journal, author('2'), assert.fail), /ineligible/);
  release();
  const checked = await execution;
  assert.equal(checked.state, 'TEST_PENDING');
  assert.equal(checked.candidate.base, f.base);
  assert.equal(checked.candidate.tree, git(f.root, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(checked.candidate.tip, git(f.root, 'rev-parse', 'HEAD'));
  assert.equal(checked.candidate.commits.length, 2);
  assert.throws(() => gate.review(f.journal, 'PASS'), /not pending/);
  assert.throws(() => gate.recordTests(f.journal, { ...testEvidence(f), exitCode: 1 }), /test evidence/);
  assert.throws(() => gate.recordTests(f.journal, { ...testEvidence(f), snapshot: 'old' }), /test evidence/);
  gate.recordTests(f.journal, testEvidence(f));
  assert.throws(() => gate.review(f.journal, 'PASS'), /review receipt/);
  assert.throws(() => gate.review(f.journal, receipt(f, '1', { kind: 'external' })), /review receipt/);
  assert.throws(() => gate.review(f.journal, receipt(f, '1', { tests: 'old' })), /review receipt/);
  assert.throws(() => gate.review(f.journal, receipt(f, '1', { reviewer: { ...reviewer(), actor: author().actor } })), /non-independent/);
  assert.throws(() => gate.review(f.journal, receipt(f, '1', { reviewer: { ...reviewer(), session: author().session } })), /non-independent/);
  assert.equal(gate.review(f.journal, receipt(f)).state, 'OWNER_PENDING');
  assert.throws(() => gate.approve(f.journal, { ...ownerApproval(f), owner: 'reviewer' }), /owner approval/);
  assert.equal(gate.approve(f.journal, ownerApproval(f)).state, 'ACCEPTED');
  assert.throws(() => gate.approve(f.journal, ownerApproval(f)), /not pending/);
  assert.deepEqual(gate.status(f.journal).history.map(({ state }) => state), [
    'READY', 'EXECUTING', 'TEST_PENDING', 'REVIEW_PENDING', 'OWNER_PENDING', 'ACCEPTED',
  ]);
  for (const args of [['run'], ['run', '--once'], ['run', '--verify-only'], ['run', '--detach'], ['watchdog'], ['resume']]) {
    assert.equal(await main(args, { cwd: f.root, runLoop: assert.fail, stderr: { write() {} } }), 3);
  }
  assert.equal(git(f.root, 'remote'), '');
  f.commit('feature.txt', 'new unreviewed tree\n');
  assert.throws(() => gate.status(f.journal), /stale/);
});

test('CRG-02: final wave, human checkpoint and disappearing later evidence fail closed', async (t) => {
  for (const options of [{ final: true }, { checkpoint: true }, { tracer: true }]) {
    const f = fixture(t, options);
    assert.throws(() => gate.enroll(f.root, f.journal, f.spec), /non-final|checkpoint/);
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  }
  const f = fixture(t);
  gate.enroll(f.root, f.journal, f.spec);
  fs.unlinkSync(path.join(f.root, '.planning/phases/01-fixture/01-02-PLAN.md'));
  await assert.rejects(gate.execute(f.journal, author(), assert.fail), /non-final|planning inputs/);
  assert.equal(gate.status(f.journal).state, 'READY');
  assert.equal(await main(['watchdog'], { cwd: f.root, watchdogReadState: assert.fail, stderr: { write() {} } }), 3);
});

test('CRG-02/03: native-shaped progress into a dependent wave or phase completion is rejected', async (t) => {
  for (const completion of ['dependent', 'phase', 'state']) {
    const f = fixture(t);
    gate.enroll(f.root, f.journal, f.spec);
    await assert.rejects(gate.execute(f.journal, author(), () => {
      f.commit('feature.txt', 'change\n');
      f.summary();
      if (completion === 'dependent') f.summary('01-02');
      else if (completion === 'phase') {
        f.write('.planning/ROADMAP.md', fs.readFileSync(path.join(f.root, '.planning/ROADMAP.md'), 'utf8').replace('[ ]', '[x]'));
      } else {
        f.write('.planning/STATE.md', '---\ncurrent_phase: "02"\nstatus: complete\n---\n\n# Project State\n');
      }
      return done;
    }), /non-final|GSD wave|planning input/);
    assert.equal(gate.status(f.journal).state, 'BLOCKED');
  }
});

test('CRG-03: rejects dirty, remote-backed, and hidden intermediate out-of-scope changes', async (t) => {
  const dirty = fixture(t);
  dirty.write('unrelated.txt', 'uncommitted\n');
  assert.throws(() => gate.enroll(dirty.root, dirty.journal, dirty.spec), /uncommitted/);
  assert.equal(fs.readFileSync(path.join(dirty.root, 'unrelated.txt'), 'utf8'), 'uncommitted\n');
  const remote = fixture(t);
  git(remote.root, 'remote', 'add', 'never-contact', '/does/not/exist');
  assert.throws(() => gate.enroll(remote.root, remote.journal, remote.spec), /remote-free/);
  const f = fixture(t);
  gate.enroll(f.root, f.journal, f.spec);
  await assert.rejects(gate.execute(f.journal, author(), () => {
    f.commit('unreviewed.txt', 'temporary out of scope\n');
    git(f.root, 'rm', '-q', 'unreviewed.txt');
    git(f.root, 'commit', '-qm', 'Remove intermediate file');
    f.commit('feature.txt', 'change\n');
    f.summary();
    return done;
  }), /exceeds reviewed scope/);

  const linked = fixture(t);
  gate.enroll(linked.root, linked.journal, linked.spec);
  await assert.rejects(gate.execute(linked.journal, author(), () => {
    fs.symlinkSync('feature.txt', path.join(linked.root, 'added.txt'));
    git(linked.root, 'add', 'added.txt');
    git(linked.root, 'commit', '-qm', 'Intermediate link');
    git(linked.root, 'rm', '-q', 'added.txt');
    git(linked.root, 'commit', '-qm', 'Remove link');
    linked.commit('feature.txt', 'regular final tree\n');
    linked.summary();
    return done;
  }), /Unsupported provisional change mode/);
});

test('CRG-03/06: a clean changed head or changed planning input invalidates approval', async (t) => {
  for (const modification of ['commit', 'planning', 'index', 'mode']) {
    const f = fixture(t);
    gate.enroll(f.root, f.journal, f.spec);
    await candidate(f, '1');
    gate.review(f.journal, receipt(f));
    if (modification === 'commit') f.commit('feature.txt', 'changed after review\n');
    else if (modification === 'planning') f.write('.planning/REQUIREMENTS.md', 'changed requirements\n');
    else {
      if (modification === 'index') {
        git(f.root, 'update-index', '--skip-worktree', 'feature.txt');
        f.write('feature.txt', 'bytes hidden from Git status\n');
      } else {
        git(f.root, 'config', 'core.filemode', 'false');
        fs.chmodSync(path.join(f.root, 'feature.txt'), 0o755);
      }
      assert.equal(git(f.root, 'status', '--porcelain'), '');
    }
    assert.throws(() => gate.approve(f.journal, ownerApproval(f)), /Snapshot|Planning input|unsupported entries|uncommitted work|executable modes/);
  }
});

test('CRG-04: a real supervisor crash can recover settled Git/planning state without re-dispatch', (t) => {
  const f = fixture(t);
  gate.enroll(f.root, f.journal, f.spec);
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const gate = require(${JSON.stringify(require.resolve('../review-prototype.js'))});
    gate.execute(process.argv[1], ${JSON.stringify(author())}, ({ root }) => {
      fs.writeFileSync(path.join(root, 'feature.txt'), 'candidate');
      execFileSync('git', ['add', 'feature.txt'], { cwd: root });
      execFileSync('git', ['commit', '-qm', 'Provisional'], { cwd: root });
      fs.writeFileSync(path.join(root, '.planning/phases/01-fixture/01-01-SUMMARY.md'), '---\\nstatus: complete\\n---\\n');
      process.exit(91);
    }).catch(() => process.exit(92));
  `;
  const child = spawnSync(process.execPath, ['-e', script, f.journal], { timeout: 10_000 });
  assert.equal(child.status, 91, child.stderr?.toString());
  assert.equal(gate.status(f.journal).state, 'EXECUTING');
  assert.equal(gate.recover(f.journal).state, 'TEST_PENDING');
  assert.throws(() => gate.recover(f.journal), /No recoverable/);
  assert.equal(gate.status(f.journal).authors.length, 1);
});

test('CRG-04/07: rejected history stays quarantined and all three completed cycles persist', async (t) => {
  const f = fixture(t);
  gate.enroll(f.root, f.journal, f.spec);
  for (let number = 1; number <= 3; number++) {
    const suffix = String(number);
    await candidate(f, suffix);
    if (number === 1) {
      gate.review(f.journal, receipt(f, 'defer', { verdict: 'INCONCLUSIVE' }));
      assert.equal(gate.status(f.journal).cycles, 0);
      assert.throws(() => gate.review(f.journal, receipt(f, 'defer', { verdict: 'INCONCLUSIVE' })), /replayed/);
    }
    const rejection = receipt(f, suffix, { verdict: 'CHANGES_REQUIRED',
      findings: [{ id: 'required-fix', path: 'feature.txt', detail: 'Expected check is missing' }] });
    gate.review(f.journal, rejection);
    assert.equal(gate.status(f.journal).cycles, number);
    if (number < 3) {
      await assert.rejects(gate.execute(f.journal, author('x' + suffix), assert.fail), /Restore the approved base/);
      f.reset();
    }
  }
  assert.equal(gate.status(f.journal).state, 'BLOCKED');
  f.reset();
  await assert.rejects(gate.execute(f.journal, author('4'), assert.fail), /ineligible/);
});

test('CRG-03/07: retry from base must resolve findings and cannot reintroduce rejected commits', async (t) => {
  const rejected = { verdict: 'CHANGES_REQUIRED', findings: [{ id: 'known-gap', path: 'feature.txt', detail: 'A defect' }] };
  for (const carry of [false, true]) {
    const f = fixture(t);
    gate.enroll(f.root, f.journal, f.spec);
    await candidate(f, '1');
    const old = gate.status(f.journal).candidate.tip;
    gate.review(f.journal, receipt(f, '1', rejected));
    f.reset();
    if (carry) {
      await assert.rejects(gate.execute(f.journal, author('2'), () => {
        git(f.root, 'reset', '--hard', old);
        f.commit('feature.txt', 'second tree\n');
        f.summary();
        return done;
      }), /rejected history/);
    } else {
      await candidate(f, '2');
      assert.throws(() => gate.review(f.journal, receipt(f, '2')), /Unresolved/);
      gate.review(f.journal, receipt(f, '2', { resolutions: [{ id: 'known-gap', detail: 'Corrected and retested' }] }));
      assert.equal(gate.approve(f.journal, ownerApproval(f)).cycles, 2);
    }
  }
});

test('CRG-01/04: missing or corrupt journal and unsuccessful transport never enable native resume', async (t) => {
  const f = fixture(t);
  gate.enroll(f.root, f.journal, f.spec);
  await assert.rejects(gate.execute(f.journal, author(), () => {
    f.commit('feature.txt', 'transport reported failure');
    f.summary();
    return { kind, settled: true, exitCode: 4 };
  }), /did not prove/);
  assert.equal(gate.status(f.journal).state, 'BLOCKED');
  assert.throws(() => gate.recover(f.journal), /No recoverable/);
  fs.unlinkSync(path.join(f.journal, 'journal.json'));
  assert.throws(() => gate.status(f.journal));
  assert.equal(await main(['run'], { cwd: f.root, runLoop: assert.fail, stderr: { write() {} } }), 3);
  fs.unlinkSync(path.join(f.root, '.planning/relay-review-prototype.json'));
  assert.equal(await main(['run'], { cwd: f.root, runLoop: assert.fail, stderr: { write() {} } }), 3);
});

test('CRG-05: a previous reviewer cannot switch into implementation in the same subscription lane', async (t) => {
  const f = fixture(t);
  f.spec.reviewerRuntime = 'codex';
  gate.enroll(f.root, f.journal, f.spec);
  await candidate(f, '1');
  const cold = { ...reviewer(), runtime: 'codex' };
  gate.review(f.journal, receipt(f, '1', { reviewer: cold, verdict: 'CHANGES_REQUIRED',
    findings: [{ id: 'bad', path: 'feature.txt', detail: 'Contains an actionable defect' }] }));
  f.reset();
  await assert.rejects(gate.execute(f.journal, { ...cold, session: 'fresh-but-same-actor' }, assert.fail), /ineligible/);
  await assert.rejects(gate.execute(f.journal, { ...author('2'), session: cold.session }, assert.fail), /ineligible/);
});
