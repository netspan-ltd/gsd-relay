'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { gitText: git, acceptedRef, readReceipt, writeOnce } = require('../review-integration.js');
const { inspectCheckpoint, recordCheckpoint, dispatchFinal, auditFinalStep, completeFinalAudits, finalPacket, reserveFinalReview, inspectFinalReviewException, recordFinalReviewException, reserveFinalReviewException, promoteFinal, recoverNyquistAudit, invalidateFinalSecurityAudit, inspectFinalSecuritySuccessor, recordFinalSecuritySuccessor, auditFinalSecuritySuccessor, resumeFinal } = require('../review-final.js');
const { captureLocalPlanning, verifyLocalRequirementsCompletion } = require('../review-local-planning.js');
const { digest, hash } = require('../review-wave.js');
const { readGsdState } = require('../gsd.js');
const { selectNextStep } = require('../orchestrator.js');
const { main } = require('../bin/gsd-relay.js');
const { runIsolatedPacketFixture } = require('../review-isolation.js');

const executor = '00000000-0000-4000-8000-000000000001';
const reviewer = '00000000-0000-4000-8000-000000000002';
const model = 'claude-sonnet-4-6';
const installed = [
  path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'gsd-core/bin/gsd-tools.cjs'),
  path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'gsd-core/bin/gsd-tools.cjs'),
];
const phaseDir = '.planning/phases/01-qualification';
const summary = phaseDir + '/01-01-SUMMARY.md';
const verification = phaseDir + '/01-VERIFICATION.md';

function native(root, ...args) {
  return spawnSync(process.execPath, [installed.find((file) => fs.existsSync(file)), 'query', ...args], { cwd: root, encoding: 'utf8', timeout: 10000 });
}

function fixture(t, config = '{}') {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-final-'));
  if (!process.env.GSD_FINAL_KEEP_FIXTURE) t.after(() => fs.rmSync(parent, { force: true, recursive: true }));
  const source = path.join(parent, 'source');
  const target = path.join(parent, 'target');
  const journal = path.join(parent, 'journal');
  fs.mkdirSync(source, { mode: 0o700 });
  fs.mkdirSync(journal, { mode: 0o700 });
  const write = (file, contents) => {
    const name = path.join(source, file);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, contents);
  };
  git(source, 'init', '-q', '-b', 'relay-review-prototype');
  git(source, 'config', 'user.name', 'Synthetic Fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid');
  write('.planning/config.json', JSON.stringify({ commit_docs: true, model_profile: 'adaptive',
    resolve_model_ids: false, model_overrides: { 'gsd-executor': 'gpt-6.1-terra', 'gsd-code-reviewer': 'sonnet' },
    effort: { agent_overrides: { 'gsd-executor': 'medium', 'gsd-code-reviewer': 'low' } },
    workflow: { auto_advance: false, code_review: false }, ...JSON.parse(config) }));
  write('.planning/ROADMAP.md', '# Roadmap\n\n## Phases\n- [ ] **Phase 1: Qualification**\n- [ ] **Phase 2: Dependent**\n\n## Phase Details\n### Phase 1: Qualification\n\n**Goal:** Gate the sentinel.\n**Requirements:** CRG-12\n**Plans:** 1 plan\n\n### Phase 2: Dependent\n\n**Goal:** Leave dependent work undispatched.\n\n## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n| 1. Qualification | 0/1 | In progress | - |\n| 2. Dependent | 0/0 | Not started | - |\n');
  write('.planning/REQUIREMENTS.md', '# Requirements\n\n- [ ] **CRG-12**: Write only the approved final sentinel.\n\n## Traceability\n\n| Requirement | Phase | Status |\n|---|---|---|\n| CRG-12 | Phase 1 | Pending |\n');
  write('.planning/STATE.md', '---\ncurrent_phase: "01"\nstatus: executing\n---\n\n# Project State\n\nPhase: 01\nStatus: Ready to execute\n');
  write(phaseDir + '/01-CONTEXT.md', '# Context\n\nThe accepted phase must remain open until independent acceptance.\n');
  write(phaseDir + '/01-01-PLAN.md', '---\nphase: "01"\nplan: "01"\nwave: 1\ndepends_on: []\nautonomous: true\nfiles_modified: [final.txt]\nrequirements: [CRG-12]\n---\n\n<objective>Write the authorised sentinel.</objective>\n\n<tasks>\n<task type="auto">\n<name>Write final sentinel</name>\n<files>final.txt</files>\n<action>Write approved followed by one newline. Commit only final.txt.</action>\n<verify><automated>node check.cjs</automated></verify>\n<done>The exact sentinel exists and the check passes.</done>\n</task>\n</tasks>\n');
  write('CRITERIA.md', 'Write exactly approved followed by a newline. Phase 2 must remain undispatched.\n');
  write('check.cjs', "const assert = require('node:assert/strict');\nconst fs = require('node:fs');\nassert.equal(fs.readFileSync('final.txt', 'utf8'), 'approved\\n');\nassert.equal(fs.existsSync('dependent.txt'), false);\nconsole.log('final qualification passed');\n");
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Synthetic qualification base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(parent, 'clone', '-q', '--no-local', source, target);
  git(target, 'remote', 'remove', 'origin');
  git(target, 'update-ref', acceptedRef, base);
  const completionPaths = ['.planning/ROADMAP.md', '.planning/STATE.md', '.planning/REQUIREMENTS.md', '.planning/state.json'];
  const spec = { source, target, journal, base, phase: '1', dependentPhase: '2', owner: 'fixture-owner',
    operation: 'write final sentinel only', changed: [...completionPaths, summary, verification, 'final.txt'],
    completionPaths, summary, verification };
  return { spec, write, parent };
}

function reviewEvents(packet, { session = reviewer, verdict = 'PASS' } = {}) {
  const result = JSON.stringify({ ...packet.bound, verdict,
    findings: verdict === 'PASS' ? [] : ['Synthetic rejection control'] });
  return [{ type: 'system', subtype: 'init', session_id: session, model, tools: [], mcp_servers: [] },
    { type: 'assistant', session_id: session, message: { model, content: [{ type: 'text', text: result }] } },
    { type: 'result', session_id: session, subtype: 'success', num_turns: 1, is_error: false, result }];
}

function fixtureReviewExecution(claim, events) {
  return { claim: hash(claim), invocation: claim.invocation, deadlineMs: claim.deadlineMs,
    elapsedMs: claim.deadlineMs - 1, exitCode: 0, signal: null, timedOut: false, reaped: true, transcript: hash(events) };
}

function fixturePromoteFinal(spec, packet, events, authors, options = {}) {
  const claim = readReceipt(path.join(spec.journal, 'final-review-dispatch.json')) ??
    reserveFinalReview(spec, packet, { invocation: digest('synthetic reviewer invocation') });
  return promoteFinal(spec, packet, events, authors, { execution: fixtureReviewExecution(claim, events), ...options });
}

function approve({ spec }, decision = 'approve') {
  recordCheckpoint(spec, { checkpoint: inspectCheckpoint(spec).checkpoint, decision, owner: spec.owner });
}

async function settle(f, covered = ['final.txt'], prepareFingerprint = () => {}) {
  const { spec, write } = f;
  const execution = await dispatchFinal(spec, ({ args }) => {
    assert.deepEqual(args, ['1', '--wave', '1']);
    const premature = native(spec.source, 'phase.complete', '1');
    assert.equal(premature.status, 1);
    assert.match(premature.stderr, /no completion record/);
    write('final.txt', 'approved\n');
    assert.equal(spawnSync(process.execPath, ['check.cjs'], { cwd: spec.source }).status, 0);
    write(summary, '---\nstatus: complete\n---\n\n# Final sentinel summary\n');
    const unverified = native(spec.source, 'phase.complete', '1');
    assert.equal(unverified.status, 1);
    assert.match(unverified.stderr, /verification is incomplete/);
    prepareFingerprint();
    const fingerprint = native(spec.source, 'verification.fingerprint', phaseDir, ...covered);
    assert.equal(fingerprint.status, 0, fingerprint.stderr);
    const { covered_digest, covered_files } = JSON.parse(fingerprint.stdout);
    assert.match(covered_digest, /^v4:sha256:[a-f0-9]{64}$/);
    assert.ok(covered.every((file) => covered_files.includes(file)));
    write(verification, '---\nstatus: passed\ncovered_digest: ' + covered_digest + '\ncovered_files: ' +
      JSON.stringify(covered_files) + '\n---\n\n# Verification\n\nThe fixture check passed.\n');
    const completed = native(spec.source, 'phase.complete', '1');
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
    assert.equal(String(JSON.parse(completed.stdout).next_phase), '2');
    git(spec.source, 'add', '.');
    git(spec.source, 'commit', '-qm', 'feat(01-01): exact scoped final candidate');
    return { kind: 'offline-synthetic', exitCode: 0, reaped: true, timedOut: false, limited: false, session: executor };
  });
  return { execution, packet: finalPacket(spec) };
}

test('CRG-13: real ready wave remains undispatched until an exact split owner decision', async (t) => {
  const f = fixture(t);
  const { spec } = f;
  const checkpoint = inspectCheckpoint(spec);
  await assert.rejects(dispatchFinal(spec, assert.fail), /pending or denied/);
  assert.throws(() => recordCheckpoint(spec, { checkpoint: checkpoint.checkpoint, owner: reviewer, decision: 'approve' }), /owner/);
  assert.equal(await main(['run'], { cwd: spec.source, runLoop: assert.fail, stderr: { write() {} } }), 3);
  assert.equal(await main(['run'], { cwd: spec.target, runLoop: assert.fail, stderr: { write() {} } }), 3);
  approve(f, 'deny');
  await assert.rejects(dispatchFinal(spec, assert.fail), /pending or denied/);
  assert.throws(() => approve(f), /Conflicting/);
  assert.equal(fs.existsSync(path.join(spec.source, 'final.txt')), false);
  assert.equal(fs.existsSync(path.join(spec.journal, 'dispatch')), false);
  const permitted = fixture(t);
  approve(permitted);
  await assert.rejects(dispatchFinal({ ...permitted.spec, operation: 'substitute operation' }, assert.fail), /pending or denied/);
  const conflicting = fixture(t, '{"workflow":{"auto_advance":true}}');
  assert.throws(() => inspectCheckpoint(conflicting.spec), /configuration/);
});

test('CRG-12/14: real phase completion is quarantined and exact acceptance survives re-entry', async (t) => {
  const f = fixture(t);
  const { spec, write } = f;
  write('rejected.txt', 'must never enter accepted history\n');
  git(spec.source, 'add', 'rejected.txt');
  git(spec.source, 'commit', '-qm', 'Rejected scratch attempt');
  const rejected = git(spec.source, 'rev-parse', 'HEAD');
  git(spec.source, 'reset', '--hard', spec.base);
  approve(f);
  const { packet } = await settle(f);
  assert.equal(readGsdState(spec.target).phases[0].roadmapComplete, false);
  assert.equal(selectNextStep(readGsdState(spec.target)).phase, '1');
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  assert.throws(() => fixturePromoteFinal(spec, packet, [], [executor]), /evidence/);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet, { session: executor }), [executor]), /independence/);
  const altered = { ...packet, bound: { ...packet.bound, snapshot: 'f'.repeat(64) } };
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(altered), [executor]), /stale/);
  write(verification, '---\nstatus: gaps_found\n---\n');
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor]), /not clean/);
  git(spec.source, 'restore', verification);
  write('final.txt', 'tampered\n');
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor]), /not clean|reviewed Git tree/);
  git(spec.source, 'restore', 'final.txt');
  git(spec.target, 'fetch', '--no-tags', '--no-write-fetch-head', '--', spec.source, packet.tip);
  git(spec.target, 'update-ref', acceptedRef, packet.tip, spec.base);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor]), /prior matching promotion intent/);
  git(spec.target, 'update-ref', acceptedRef, spec.base, packet.tip);
  const interrupted = spawnSync(process.execPath, ['-e',
    'const { promoteFinal } = require(process.argv[1]); const input = JSON.parse(require("node:fs").readFileSync(0)); ' +
    'const [spec, packet, events, authors, execution] = input; promoteFinal(spec, packet, events, authors, { execution, afterRef: () => process.exit(71) });', require.resolve('../review-final.js')],
  { input: JSON.stringify([spec, packet, reviewEvents(packet), [executor],
    fixtureReviewExecution(readReceipt(path.join(spec.journal, 'final-review-dispatch.json')), reviewEvents(packet))]), encoding: 'utf8', timeout: 30000 });
  assert.equal(interrupted.status, 71, interrupted.stderr);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), packet.tip);
  assert.equal(fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor]).tree, packet.tree);
  assert.equal(git(spec.target, 'rev-list', spec.base + '..' + acceptedRef), packet.tip);
  assert.throws(() => git(spec.target, 'cat-file', '-e', rejected), /Git operation failed/);
  await assert.rejects(dispatchFinal(spec, assert.fail), /base changed/);
  const resume = path.join(f.parent, 'resume');
  git(f.parent, 'clone', '-q', '--no-local', spec.target, resume);
  git(resume, 'remote', 'remove', 'origin');
  git(resume, 'fetch', '-q', '--', spec.target, acceptedRef);
  git(resume, 'checkout', '-q', '-B', 'relay-review-prototype', 'FETCH_HEAD');
  for (const gsdToolsPath of installed) {
    const state = readGsdState(resume, { gsdToolsPath });
    assert.equal(state.phases[0].roadmapComplete, true);
    assert.equal(state.phases[0].verificationStatus, 'passed');
    assert.equal(selectNextStep(state).phase, '2');
  }
  assert.equal(git(resume, 'rev-parse', 'HEAD^{tree}'), packet.tree);
  assert.equal(fs.existsSync(path.join(resume, 'dependent.txt')), false);
  assert.equal(fs.readFileSync(path.join(resume, verification), 'utf8'), fs.readFileSync(path.join(spec.source, verification), 'utf8'));
  assert.equal(await main(['run'], { cwd: resume, runLoop: assert.fail, stderr: { write() {} } }), 3);
  git(spec.target, 'update-ref', acceptedRef, spec.base, packet.tip);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor]), /Completed final promotion/);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

test('CRG-12/14: a completed rejected review remains terminal for the qualification candidate', async (t) => {
  const f = fixture(t);
  approve(f);
  const { packet } = await settle(f);
  assert.throws(() => fixturePromoteFinal(f.spec, packet, reviewEvents(packet, { verdict: 'CHANGES_REQUIRED' }), [executor]), /PASS required/);
  assert.throws(() => fixturePromoteFinal(f.spec, packet, reviewEvents(packet), [executor]), /retained execution differs/);
  assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
  assert.equal(readGsdState(f.spec.target).phases[0].roadmapComplete, false);
});

test('CRG-12: GSD PASS with substituted verification coverage cannot become a review packet', async (t) => {
  const f = fixture(t);
  approve(f);
  await assert.rejects(settle(f, ['CRITERIA.md']), /Missing native verification coverage/);
  assert.equal(readGsdState(f.spec.source).phases[0].verificationStatus, 'passed');
  assert.equal(readGsdState(f.spec.target).phases[0].roadmapComplete, false);
});

test('CRG-12/14: native PASS with ignored local fingerprint input fails qualification', async (t) => {
  const f = fixture(t);
  const { spec } = f;
  const ignored = 'ignored-input.txt';
  approve(f);
  await assert.rejects(settle(f, ['final.txt', ignored], () => {
    fs.appendFileSync(path.join(spec.source, '.git/info/exclude'), '\n' + ignored + '\n');
    f.write(ignored, 'Only the quarantine has these bytes.\n');
  }), /checkout is not clean|outside the exact Git tree/);
  assert.equal(git(spec.source, 'check-ignore', ignored), ignored);
  assert.equal(git(spec.source, 'ls-tree', 'HEAD', '--', ignored), '');
  const nativeState = readGsdState(spec.source);
  assert.equal(nativeState.phases[0].verificationStatus, 'passed');
  assert.equal(nativeState.phases[0].roadmapComplete, true);
  assert.equal(readGsdState(spec.target).phases[0].roadmapComplete, false);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

const auditRoles = Object.freeze({
  nyquist: '00000000-0000-4000-8000-000000000010',
  security: '00000000-0000-4000-8000-000000000011',
  verifier: '00000000-0000-4000-8000-000000000012',
});

function auditedFixture(t, configOverride = {}) {
  const f = fixture(t, JSON.stringify({
    workflow: { auto_advance: false, code_review: false, api_coverage_gate: false,
      ui_review: false, nyquist_validation: true, security_enforcement: true, security_asvs_level: 1, security_block_on: 'low' },
    ...configOverride,
  }));
  f.spec.phaseAudit = true;
  f.spec.changed.push(phaseDir + '/01-VALIDATION.md', phaseDir + '/01-SECURITY.md');
  return f;
}

function auditTransport(f, variant) {
  return ({ step, report }) => {
    const { spec, write } = f;
    const phase = variant === 'wrong-phase' ? '2' : step === 'verifier'
      ? (variant === 'wrong-slug' ? '01-other' : '01-qualification') : '1';
    let fields;
    if (step === 'nyquist') {
      fields = 'status: validated\nnyquist_compliant: ' + (variant !== 'failed-nyquist');
    } else if (step === 'security') {
      fields = 'status: verified\nthreats_open: ' + (variant === 'failed-security' ? '1' : '0') +
        '\nasvs_level: ' + (variant === 'wrong-asvs' ? '2' : '1');
      if (variant !== 'missing-policy') {
        fields += '\nblock_on: ' + (variant === 'wrong-policy' ? 'high' : variant === 'malformed-policy' ? '[low, high]' : 'low');
        if (variant === 'duplicate-policy') fields += '\nblock_on: low';
      }
    } else {
      const fingerprint = native(spec.source, 'verification.fingerprint', phaseDir,
        spec.changed.find((name) => !name.startsWith('.planning/')), phaseDir + '/01-VALIDATION.md', phaseDir + '/01-SECURITY.md');
      assert.equal(fingerprint.status, 0, fingerprint.stderr);
      const { covered_files, covered_digest } = JSON.parse(fingerprint.stdout);
      fields = 'status: ' + (variant === 'failed-verifier' ? 'gaps_found' : 'passed') +
        '\ncovered_digest: ' + covered_digest + '\ncovered_files: ' + JSON.stringify(covered_files);
    }
    if (variant === 'malformed') fields += '\nstatus: draft';
    if (variant === 'duplicate-digest') fields += '\ncovered_digest: v4:sha256:' + '0'.repeat(64);
    write(report, '---\nphase: "' + phase + '"\n' + fields + '\n---\n\n# Synthetic audit evidence\n' +
      (variant === 'wrong-footer' ? 'Only open threats at or above `high` count toward threats_open.\n' : ''));
    if (spec.planningMode !== 'local') {
      git(spec.source, 'add', '--', report);
      git(spec.source, 'commit', '-qm', 'Provisional ' + step + ' report');
    }
    return { kind: 'offline-synthetic', exitCode: 0, reaped: true, timedOut: false, limited: false, session: auditRoles[step] };
  };
}

function beginAuditedWave(f) {
  f.write('final.txt', 'approved\n');
  f.write(summary, '---\nstatus: complete\n---\n\n# Final sentinel summary\n');
  git(f.spec.source, 'add', 'final.txt', ...(f.spec.planningMode === 'local' ? [] : [summary]));
  git(f.spec.source, 'commit', '-qm', 'feat(01-01): sentinel provisional implementation');
}

function closeAuditedWave(f, bypass = false) {
  const { spec } = f;
  let result;
  if (bypass) {
    const close = native(spec.source, 'phase.complete', '1');
    assert.equal(close.status, 0, close.stderr);
    result = JSON.parse(close.stdout);
  } else {
    result = completeFinalAudits(spec);
  }
  const old = git(spec.source, 'rev-parse', 'HEAD');
  git(spec.source, 'add', '.');
  const tree = git(spec.source, 'write-tree');
  const tip = git(spec.source, 'commit-tree', tree, '-p', spec.base, '-m', 'feat(01-01): exact phase-audited candidate');
  git(spec.source, 'update-ref', '--no-deref', 'refs/heads/relay-review-prototype', tip, old);
  return { native: result, end: { kind: 'offline-synthetic', exitCode: 0,
    reaped: true, timedOut: false, limited: false, session: executor } };
}

test('CRG-16/17/18: real native audit hooks, scoped receipts and fresh accepted re-entry', async (t) => {
  const f = auditedFixture(t);
  const { spec } = f;
  await assert.rejects(auditFinalStep(spec, 'nyquist', assert.fail), /No authorised/);
  approve(f);
  let closes;
  await dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    await assert.rejects(auditFinalStep(spec, 'security', assert.fail), /settled phase nyquist evidence/);
    const outputs = [];
    for (const step of Object.keys(auditRoles)) outputs.push(await auditFinalStep(spec, step, auditTransport(f)));
    assert.equal(outputs[1].before, outputs[0].after);
    assert.deepEqual(outputs[1].securityPolicy, { asvsLevel: 1, blockOn: 'low' });
    await assert.rejects(auditFinalStep(spec, 'security', assert.fail), /already dispatched/);
    await assert.rejects(auditFinalSecuritySuccessor(spec, assert.fail), /Verified security invalidation required/);
    await assert.rejects(auditFinalStep(spec, 'nyquist', assert.fail), /already dispatched/);
    f.write('final.txt', 'changed after verification\n');
    const stale = native(spec.source, 'phase.complete', '1');
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /verification is incomplete/);
    git(spec.source, 'restore', 'final.txt');
    closes = closeAuditedWave(f);
    return closes.end;
  });
  assert.equal(closes.native.has_warnings, false, JSON.stringify(closes.native.warnings));
  const packet = finalPacket(spec);
  assert.equal(packet.phaseAudits.length, 3);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  assert.equal(await main(['run'], { cwd: spec.source, runLoop: assert.fail, stderr: { write() {} } }), 3);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet, { session: auditRoles.security }), [executor]), /independence/);
  assert.throws(() => fixturePromoteFinal(spec, packet, [], [executor]), /evidence/);
  const complete = fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor]);
  assert.equal(complete.tip, packet.tip);
  assert.equal(fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor], { afterRef: assert.fail }).tree, packet.tree);
  const resume = path.join(f.parent, 'audit-reentry');
  git(f.parent, 'clone', '-q', '--no-local', spec.target, resume);
  git(resume, 'remote', 'remove', 'origin');
  git(resume, 'fetch', '-q', '--', spec.target, acceptedRef);
  git(resume, 'checkout', '-q', '-B', 'relay-review-prototype', 'FETCH_HEAD');
  for (const gsdToolsPath of installed) {
    const state = readGsdState(resume, { gsdToolsPath });
    assert.equal(state.phases[0].complete, true);
    assert.equal(selectNextStep(state).phase, '2');
  }
  assert.equal(git(resume, 'rev-parse', 'HEAD^{tree}'), packet.tree);
  assert.equal(fs.existsSync(path.join(resume, 'dependent.txt')), false);
  assert.equal(await main(['run'], { cwd: resume, runLoop: assert.fail, stderr: { write() {} } }), 3);
});

test('CRG-16/17: native close with advisory audit warnings is not phase acceptance', async (t) => {
  const f = auditedFixture(t);
  approve(f);
  await dispatchFinal(f.spec, () => {
    beginAuditedWave(f);
    const fp = native(f.spec.source, 'verification.fingerprint', phaseDir, 'final.txt');
    assert.equal(fp.status, 0);
    const certificate = JSON.parse(fp.stdout);
    f.write(verification, '---\nphase: "1"\nstatus: passed\ncovered_digest: ' + certificate.covered_digest +
      '\ncovered_files: ' + JSON.stringify(certificate.covered_files) + '\n---\n');
    const closes = closeAuditedWave(f, true);
    assert.match(closes.native.warnings.join('; '), /VALIDATION.md: missing/);
    assert.match(closes.native.warnings.join('; '), /SECURITY.md: missing/);
    return closes.end;
  });
  assert.equal(readGsdState(f.spec.source).phases[0].complete, true);
  assert.throws(() => finalPacket(f.spec), /Unexpected final completion scope/);
  assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
  assert.equal(readGsdState(f.spec.target).phases[0].roadmapComplete, false);
});

test('CRG-16/17: conflicting mode and individual foreign, malformed or failed outputs do not settle', async (t) => {
  const local = auditedFixture(t, { commit_docs: false });
  assert.throws(() => inspectCheckpoint(local.spec), /stable flat tracked planning/);
  const extra = auditedFixture(t, { workflow: { auto_advance: false, nyquist_validation: true,
    security_enforcement: true, api_coverage_gate: true } });
  assert.throws(() => inspectCheckpoint(extra.spec), /Unsupported effective GSD audit hooks/);
  const nativeOnly = auditedFixture(t);
  nativeOnly.spec.phaseAuditTransport = 'native-gsd';
  approve(nativeOnly);
  await assert.rejects(dispatchFinal(nativeOnly.spec, async () => {
    beginAuditedWave(nativeOnly);
    await auditFinalStep(nativeOnly.spec, 'nyquist', auditTransport(nativeOnly));
  }), /transport did not settle/);
  assert.equal(git(nativeOnly.spec.target, 'rev-parse', acceptedRef), nativeOnly.spec.base);
  for (const [step, variant, failure] of [
    ['nyquist', 'wrong-phase', /another phase/],
    ['nyquist', 'malformed', /Malformed/],
    ['nyquist', 'failed-nyquist', /unresolved coverage/],
    ['security', 'failed-security', /unresolved findings/],
    ['verifier', 'failed-verifier', /did not pass/],
    ['verifier', 'wrong-slug', /another phase/],
    ['verifier', 'duplicate-digest', /Malformed/],
  ]) {
    const f = auditedFixture(t);
    approve(f);
    await assert.rejects(dispatchFinal(f.spec, async () => {
      beginAuditedWave(f);
      for (const selected of Object.keys(auditRoles)) {
        await auditFinalStep(f.spec, selected, auditTransport(f, selected === step ? variant : undefined));
        if (selected === step) assert.fail('invalid audit was settled');
      }
    }), failure);
    assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
    assert.equal(fs.existsSync(path.join(f.spec.journal, step + '-phase-result.json')), false);
  }
});

test('CRG-18: interrupted verifier reservation survives a fresh controller and blocks redispatch', async (t) => {
  const f = auditedFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    await auditFinalStep(spec, 'nyquist', auditTransport(f));
    await auditFinalStep(spec, 'security', auditTransport(f));
    const modulePath = require.resolve('../review-final.js');
    const first = spawnSync(process.execPath, ['-e',
      'require(process.argv[1]).auditFinalStep(JSON.parse(process.argv[2]), "verifier", () => process.exit(73))',
      modulePath, JSON.stringify(spec)], { encoding: 'utf8', timeout: 20000 });
    assert.equal(first.status, 73, first.stderr);
    const restarted = spawnSync(process.execPath, ['-e',
      'require(process.argv[1]).auditFinalStep(JSON.parse(process.argv[2]), "verifier", () => process.exit(74))' +
      '.catch(e => { console.error(e.message); process.exit(75); })',
      modulePath, JSON.stringify(spec)], { encoding: 'utf8', timeout: 20000 });
    assert.equal(restarted.status, 75, restarted.stderr);
    assert.match(restarted.stderr, /already dispatched/);
    throw new Error('Verifier needs reconciliation');
  }), /reconciliation/);
  assert.equal(fs.existsSync(path.join(spec.source, verification)), false);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  assert.equal(readGsdState(spec.target).phases[0].roadmapComplete, false);
});

test('CRG-17: temporary replacements of original phase criteria cannot enter the first audit', async (t) => {
  const f = auditedFixture(t);
  approve(f);
  await assert.rejects(dispatchFinal(f.spec, async () => {
    beginAuditedWave(f);
    f.write('.planning/REQUIREMENTS.md', '# Weakened criteria\n');
    git(f.spec.source, 'add', '.planning/REQUIREMENTS.md');
    git(f.spec.source, 'commit', '-qm', 'Temporary out-of-scope requirements');
    await auditFinalStep(f.spec, 'nyquist', assert.fail);
  }), /changed original audit inputs/);
  assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
  assert.equal(fs.existsSync(path.join(f.spec.journal, 'nyquist-phase-dispatch.json')), false);
});

test('CRG-17/18: a fresh native close with all reports still needs the exact controller completion claim', async (t) => {
  const f = auditedFixture(t);
  approve(f);
  await dispatchFinal(f.spec, async () => {
    beginAuditedWave(f);
    for (const step of Object.keys(auditRoles)) await auditFinalStep(f.spec, step, auditTransport(f));
    return closeAuditedWave(f, true).end;
  });
  assert.equal(readGsdState(f.spec.source).phases[0].complete, true);
  assert.throws(() => finalPacket(f.spec), /exact native completion evidence/);
  assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
});

const auditReport = phaseDir + '/01-VALIDATION.md';
const buffers = (value) => Buffer.from(JSON.stringify(value));
const capturePin = (claim, capture) => hash([hash(claim),
  ...['preflight', 'launch', 'exit', 'stream', 'report'].map((field) => digest(capture[field]))]);

async function recoveryFixture(t) {
  const f = auditedFixture(t);
  const { spec } = f;
  spec.phaseAuditTransport = 'native-gsd';
  const checkpoint = inspectCheckpoint(spec);
  approve(f);
  let capture;
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    await auditFinalStep(spec, 'nyquist', ({ before, report }) => {
      const session = auditRoles.nyquist;
      const model = 'claude-sonnet-4-6';
      const stamp = '2026-12-27T21:32:48.003Z';
      const nativeReport = '---\nphase: "01"\nstatus: validated\nnyquist_compliant: true\ncandidate: ' + before + '\n---\n\nFixture evidence\n';
      const assistant = (content) => ({type:'assistant', session_id:session, timestamp:stamp, message:{model, content}});
      const output = (id, content) => ({type:'user', session_id:session,
        message:{content:[{type:'tool_result', tool_use_id:id, is_error:false, content}]}});
      const bash = (id, command) => assistant([{type:'tool_use', name:'Bash', id, input:{command}}]);
      const events = [
        {type:'system',subtype:'hook_response',session_id:session, exit_code:0, stdout:'NYQUIST-SANDBOX-OK'},
        {type:'system',subtype:'init',session_id:session, model, tools:['Bash'],mcp_servers:[]},
        {type:'rate_limit_event',session_id:session,rate_limit_info:{status:'allowed',isUsingOverage:false}},
        bash('test','node --test sentinel.test.cjs'),
        output('test','final qualification passed\n# pass 1\n# fail 0'),
        bash('write',"cat > /fixture/" + report + " << 'EOF'\n" + nativeReport + 'EOF\necho "Written."'),
        output('write','Written.'),
        assistant([{type:'text',text:'Nyquist fixture completed.'}]),
        {type:'result',subtype:'success',is_error:false,session_id:session,num_turns:4},
      ];
      capture = {
        preflight: buffers({exactStartup:true,sentinel:true,credentialHiddenFromTool:true,noToolNetwork:true,readonlyGit:true,
          providerDispatches:0,configuration:'f'.repeat(64),accepted:spec.base,candidate:before,checkpoint,
          candidateTree:git(spec.source,'rev-parse','HEAD^{tree}'), acceptedTree:git(spec.target,'rev-parse','HEAD^{tree}')}),
        launch:buffers({before,report,model,effort:'low',maxTurns:8,timeoutMs:90000}),
        exit:buffers({status:0,signal:null}),
        stream:Buffer.from(events.map((entry)=>JSON.stringify(entry)).join('\n')),
        report:Buffer.from(nativeReport),
      };
      f.write(report,nativeReport);
      git(spec.source,'add','--',report);
      throw new Error('Fixture commit failed after successful native audit');
    });
  }), /Fixture commit failed/);
  const claimPath = path.join(spec.journal,'nyquist-phase-dispatch.json');
  const claim = readReceipt(claimPath);
  return { ...f, capture, claim, claimPath, expected: capturePin(claim, capture) };
}

function freshRecovery(f, interrupt = false) {
  return spawnSync(process.execPath, ['-e',
    'const {recoverNyquistAudit}=require(process.argv[1]); const p=JSON.parse(require("node:fs").readFileSync(0));' +
    'const capture=Object.fromEntries(Object.entries(p.capture).map(([field,value])=>[field,Buffer.from(value,"base64")]));' +
    'console.log(JSON.stringify(recoverNyquistAudit(p.spec,capture,p.expected,{afterCommit:()=>{if(p.interrupt)process.exit(71)}})));',
    require.resolve('../review-final.js')],
  { input:JSON.stringify({ spec:f.spec, expected:f.expected, interrupt,
    capture:Object.fromEntries(Object.entries(f.capture).map(([field,value])=>[field,value.toString('base64')])) }),
  encoding:'utf8',timeout:45000 });
}

function assertReceipt(f, receipt) {
  assert.equal(receipt.before,f.claim.before);
  assert.equal(receipt.claim,hash(f.claim));
  assert.equal(receipt.recovery,f.expected);
  assert.equal(receipt.session,auditRoles.nyquist);
  assert.equal(git(f.spec.source,'rev-parse','HEAD'),receipt.after);
  assert.equal(git(f.spec.source,'rev-list','--parents',f.claim.before+'..HEAD'),receipt.after+' '+f.claim.before);
  assert.equal(git(f.spec.source,'rev-parse',receipt.after+'^{tree}'),receipt.outputTree);
  assert.equal(git(f.spec.source,'rev-parse',receipt.before+'^{tree}'),receipt.inputTree);
  assert.equal(git(f.spec.source,'rev-parse','HEAD:'+auditReport),receipt.blob);
  assert.equal(git(f.spec.source,'show','-s','--format=%an <%ae>|%cn <%ce>','HEAD'),
    'Relay Audit <relay-audit@example.invalid>|Relay Audit <relay-audit@example.invalid>');
  assert.deepEqual(fs.readFileSync(path.join(f.spec.source,auditReport)),f.capture.report);
  assert.equal(git(f.spec.source,'diff','--name-only',receipt.before,receipt.after),auditReport);
  assert.deepEqual(readReceipt(f.claimPath),f.claim);
  assert.deepEqual(readReceipt(path.join(f.spec.journal,'nyquist-phase-result.json')),receipt);
  assert.equal(git(f.spec.target,'rev-parse',acceptedRef),f.spec.base);
  assert.equal(git(f.spec.target,'rev-parse',acceptedRef+'^{tree}'),JSON.parse(f.capture.preflight).acceptedTree);
}

test('CRG-19: settle a successful native capture once with command-scoped identity and no hooks', async (t) => {
  const f = await recoveryFixture(t);
  const hook = path.join(f.spec.source,'.git/hooks/reference-transaction');
  fs.writeFileSync(hook,'#!/bin/sh\ntouch .git/hook-ran\nexit 1\n',{mode:0o700});
  git(f.spec.source,'config','author.name','Identity that must not be inherited');
  git(f.spec.source,'config','committer.email','unrelated@example.invalid');
  const localConfig = fs.readFileSync(path.join(f.spec.source,'.git/config'));
  await assert.rejects(auditFinalSecuritySuccessor(f.spec, assert.fail), /Verified security invalidation required/);
  await assert.rejects(auditFinalStep(f.spec, 'nyquist', assert.fail), /already dispatched/);
  const receipt = recoverNyquistAudit(f.spec,f.capture,f.expected);
  assertReceipt(f,receipt);
  assert.equal(fs.existsSync(path.join(f.spec.source,'.git/hook-ran')),false);
  assert.deepEqual(fs.readFileSync(path.join(f.spec.source,'.git/config')),localConfig);
  assert.deepEqual(recoverNyquistAudit(f.spec,f.capture,f.expected),receipt);
  await assert.rejects(auditFinalStep(f.spec,'nyquist',assert.fail),/already dispatched/);
  await assert.rejects(auditFinalStep(f.spec,'verifier',assert.fail),/settled phase security evidence/);
  assert.equal(fs.existsSync(path.join(f.spec.journal,'verifier-phase-dispatch.json')),false);
});

test('CRG-19: a fresh controller reconciles interruption after the exact commit', async (t) => {
  const f = await recoveryFixture(t);
  const crashed = freshRecovery(f,true);
  assert.equal(crashed.status,71,crashed.stderr);
  const provisional = git(f.spec.source,'rev-parse','HEAD');
  assert.notEqual(provisional,f.claim.before);
  assert.equal(readReceipt(path.join(f.spec.journal,'nyquist-phase-result.json')),null);
  const recovered = freshRecovery(f);
  assert.equal(recovered.status,0,recovered.stderr);
  const receipt = JSON.parse(recovered.stdout);
  assert.equal(receipt.after,provisional);
  assertReceipt(f,receipt);
  const repeated = freshRecovery(f);
  assert.equal(repeated.status,0,repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout),receipt);
});

test('CRG-19: malformed, failed, mismatched and modified recovery evidence is rejected', async (t) => {
  const f = await recoveryFixture(t);
  const {spec,capture,claim} = f;
  const badExit = {...capture,exit:buffers({status:1,signal:null})};
  assert.throws(()=>recoverNyquistAudit(spec,badExit,capturePin(claim,badExit)),/launch, preflight or exit/);
  const events = capture.stream.toString().split('\n').map(JSON.parse);
  events.at(-1).subtype = 'error_max_turns';
  const incomplete = {...capture,stream:Buffer.from(events.map((e)=>JSON.stringify(e)).join('\n'))};
  assert.throws(()=>recoverNyquistAudit(spec,incomplete,capturePin(claim,incomplete)),/did not settle/);
  const wrongLaunch = {...capture,launch:buffers({...JSON.parse(capture.launch),before:spec.base})};
  assert.throws(()=>recoverNyquistAudit(spec,wrongLaunch,capturePin(claim,wrongLaunch)),/launch, preflight or exit/);
  const altered = {...capture,report:Buffer.concat([capture.report,Buffer.from('tampered\n')])};
  assert.throws(()=>recoverNyquistAudit(spec,altered,capturePin(claim,altered)),/Missing exact report write/);
  assert.throws(()=>recoverNyquistAudit(spec,capture,'0'.repeat(64)),/trusted claim fingerprint/);
  f.write(auditReport,'modified\n');
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/exact staged addition/);
  fs.unlinkSync(path.join(spec.source,auditReport));
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/exact staged addition/);
  fs.writeFileSync(path.join(spec.source,auditReport),capture.report);
  f.write('unrelated.txt','extra\n');
  git(spec.source,'add','unrelated.txt');
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/no unrelated changes/);
  git(spec.source,'restore','--staged','unrelated.txt');
  fs.unlinkSync(path.join(spec.source,'unrelated.txt'));
  const req = '.planning/REQUIREMENTS.md';
  f.write(req,'Modified original requirements\n');
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/no unrelated changes/);
  git(spec.source,'restore',req);
  const original = fs.readFileSync(f.claimPath);
  fs.unlinkSync(f.claimPath);
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/Original Nyquist dispatch claim/);
  fs.writeFileSync(f.claimPath,JSON.stringify({record:claim,checksum:'0'.repeat(64)}));
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/Invalid promotion record checksum/);
  const wrongClaim = {...claim,phase:'2'};
  fs.writeFileSync(f.claimPath,JSON.stringify({record:wrongClaim,checksum:hash(wrongClaim)}));
  assert.throws(()=>recoverNyquistAudit(spec,capture,capturePin(wrongClaim,capture)),/Original Nyquist dispatch claim/);
  fs.writeFileSync(f.claimPath,original);
  git(spec.source,'commit','--allow-empty','--only','-qm','Moved candidate');
  assert.throws(()=>recoverNyquistAudit(spec,capture,f.expected),/not clean|staged bytes changed|recovery HEAD/);
  assert.equal(readReceipt(path.join(spec.journal,'nyquist-phase-result.json')),null);
  assert.equal(git(spec.target,'rev-parse',acceptedRef),spec.base);
});

test('CRG-20: incorrect, missing, malformed and conflicting native security policies do not settle', async (t) => {
  for (const variant of ['wrong-policy', 'missing-policy', 'malformed-policy', 'wrong-footer', 'wrong-asvs', 'duplicate-policy']) {
    const f = auditedFixture(t);
    approve(f);
    await assert.rejects(dispatchFinal(f.spec, async () => {
      beginAuditedWave(f);
      await auditFinalStep(f.spec, 'nyquist', auditTransport(f));
      await auditFinalStep(f.spec, 'security', auditTransport(f, variant));
    }), /Security report policy.*different from the approved policy/);
    assert.equal(readReceipt(path.join(f.spec.journal, 'security-phase-result.json')), null);
    assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
    await assert.rejects(auditFinalStep(f.spec, 'security', assert.fail), /already dispatched/);
  }
});

test('CRG-20: fresh re-entry rejects a legacy mismatched receipt and preserves invalidation', async (t) => {
  const f = auditedFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    await auditFinalStep(spec, 'nyquist', auditTransport(f));
    await auditFinalStep(spec, 'security', auditTransport(f, 'wrong-policy'));
  }), /Security report policy.*different from the approved policy/);
  const receiptPath = path.join(spec.journal, 'security-phase-result.json');
  const claimPath = path.join(spec.journal, 'security-phase-dispatch.json');
  const claim = readReceipt(claimPath);
  const after = git(spec.source, 'rev-parse', 'HEAD');
  const prior = { claim: hash(claim), before: claim.before, after, blob: git(spec.source, 'rev-parse', 'HEAD:' + phaseDir + '/01-SECURITY.md'),
    session: auditRoles.security, kind: 'offline-synthetic',
    inputTree: git(spec.source, 'rev-parse', claim.before + '^{tree}'), outputTree: git(spec.source, 'rev-parse', 'HEAD^{tree}') };
  writeOnce(receiptPath, prior);
  const receiptBytes = fs.readFileSync(receiptPath);
  await assert.rejects(auditFinalStep(spec, 'verifier', assert.fail), /Security report policy/);
  assert.throws(() => completeFinalAudits(spec), /Security report policy/);
  const invalid = invalidateFinalSecurityAudit(spec);
  assert.equal(invalid.receipt, hash(prior));
  assert.equal(invalid.approvedPolicy.blockOn, 'low');
  assert.equal(invalid.declared.blockOn, 'high');
  assert.deepEqual(invalidateFinalSecurityAudit(spec), invalid);
  assert.deepEqual(fs.readFileSync(receiptPath), receiptBytes);
  const child = spawnSync(process.execPath, ['-e',
    'const a=require(process.argv[1]); a.auditFinalStep(JSON.parse(process.argv[2]), "verifier", ()=>process.exit(77))' +
    '.catch(e=>{console.error(e.message);process.exit(72)})',
    require.resolve('../review-final'), JSON.stringify(spec)], { encoding: 'utf8', timeout: 20000 });
  assert.equal(child.status, 72, child.stderr);
  assert.match(child.stderr, /receipt is invalidated/);
  assert.equal(readReceipt(path.join(spec.journal, 'verifier-phase-dispatch.json')), null);
  assert.equal(readReceipt(path.join(spec.journal, 'phase-completion-dispatch.json')), null);
  await assert.rejects(auditFinalStep(spec, 'security', assert.fail), /already dispatched/);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

test('CRG-20: a changed effective threshold blocks reuse of previously good evidence', async (t) => {
  const f = auditedFixture(t);
  approve(f);
  await assert.rejects(dispatchFinal(f.spec, async () => {
    beginAuditedWave(f);
    await auditFinalStep(f.spec, 'nyquist', auditTransport(f));
    await auditFinalStep(f.spec, 'security', auditTransport(f));
    const config = JSON.parse(fs.readFileSync(path.join(f.spec.source, '.planning/config.json')));
    config.workflow.security_block_on = 'high';
    f.write('.planning/config.json', JSON.stringify(config));
    git(f.spec.source, 'add', '.planning/config.json');
    git(f.spec.source, 'commit', '-qm', 'Changed threshold');
    await auditFinalStep(f.spec, 'verifier', assert.fail);
  }), /stable flat tracked planning/);
  assert.equal(readReceipt(path.join(f.spec.journal, 'verifier-phase-dispatch.json')), null);
  assert.equal(git(f.spec.target, 'rev-parse', acceptedRef), f.spec.base);
});

const rejectedRef = 'refs/relay-integration/invalidated-security';
const successorSession = '00000000-0000-4000-8000-000000000013';

async function invalidatedSecurityFixture(t) {
  const f = auditedFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    await auditFinalStep(spec, 'nyquist', auditTransport(f));
    await auditFinalStep(spec, 'security', auditTransport(f, 'wrong-policy'));
  }), /Security report policy/);
  const recordPath = (name) => path.join(spec.journal, name + '.json');
  const security = readReceipt(recordPath('security-phase-dispatch'));
  const nyquist = readReceipt(recordPath('nyquist-phase-result'));
  const after = git(spec.source, 'rev-parse', 'HEAD');
  const securityReport = phaseDir + '/01-SECURITY.md';
  const prior = { claim: hash(security), before: security.before, after,
    blob: git(spec.source, 'rev-parse', 'HEAD:' + securityReport), session: auditRoles.security, kind: 'offline-synthetic',
    inputTree: nyquist.outputTree, outputTree: git(spec.source, 'rev-parse', 'HEAD^{tree}') };
  writeOnce(recordPath('security-phase-result'), prior);
  const invalidation = invalidateFinalSecurityAudit(spec);
  const originalFiles = ['security-phase-dispatch', 'security-phase-result', 'security-phase-invalidation',
    'nyquist-phase-dispatch', 'nyquist-phase-result'];
  const originals = originalFiles.map((name) => fs.readFileSync(recordPath(name)));
  const assertRetained = () => {
    assert.deepEqual(originalFiles.map((name) => fs.readFileSync(recordPath(name))), originals);
    assert.equal(git(spec.source, 'rev-parse', rejectedRef + ':' + securityReport), prior.blob);
    assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
    assert.equal(fs.existsSync(path.join(spec.source, 'dependent.txt')), false);
    assert.equal(readGsdState(spec.target).phases[0].roadmapComplete, false);
    assert.equal(readReceipt(recordPath('phase-completion-dispatch')), null);
  };
  git(spec.source, 'update-ref', rejectedRef, after, '0'.repeat(40));
  const scope = inspectFinalSecuritySuccessor(spec);
  assert.equal(scope.invalidation, hash(invalidation));
  assert.equal(scope.originalClaim, hash(security));
  assert.equal(scope.nyquistReceipt, hash(nyquist));
  const owner = { decision: 'approve', owner: spec.owner, scope: scope.approvalScope };
  return { ...f, nyquist, scope, owner, prior, recordPath, assertRetained };
}

test('CRG-21: one exact authorised successor preserves Nyquist and the rejected audit on fresh re-entry', async (t) => {
  const f = await invalidatedSecurityFixture(t);
  const { spec } = f;
  await assert.rejects(auditFinalSecuritySuccessor(spec, assert.fail), /authorisation required/);
  await assert.rejects(auditFinalStep(spec, 'verifier', assert.fail), /receipt is invalidated/);
  assert.throws(() => recordFinalSecuritySuccessor(spec, { ...f.owner, owner: 'other-owner' }), /authorisation required/);
  assert.throws(() => recordFinalSecuritySuccessor(spec, { ...f.owner, scope: '0'.repeat(64) }), /authorisation required/);
  recordFinalSecuritySuccessor(spec, f.owner);
  await assert.rejects(auditFinalSecuritySuccessor(spec, assert.fail), /candidate or accepted base changed/);
  git(spec.source, 'reset', '--keep', f.nyquist.after);
  assert.deepEqual(inspectFinalSecuritySuccessor(spec), f.scope);
  f.write('.planning/REQUIREMENTS.md', 'Changed requirement\n');
  await assert.rejects(auditFinalSecuritySuccessor(spec, assert.fail), /not clean/);
  git(spec.source, 'restore', '.planning/REQUIREMENTS.md');
  assert.equal(readReceipt(f.recordPath('security-successor-phase-dispatch')), null);
  const settled = await auditFinalSecuritySuccessor(spec, (request) => {
    assert.equal(request.before, f.nyquist.after);
    assert.deepEqual(request.securityPolicy, { asvsLevel: 1, blockOn: 'low' });
    return { ...auditTransport(f)(request), session: successorSession };
  });
  const claim = readReceipt(f.recordPath('security-successor-phase-dispatch'));
  assert.equal(claim.approval, hash(f.owner));
  assert.equal(claim.successor.invalidation, f.scope.invalidation);
  assert.equal(claim.successor.requirements, git(spec.source, 'rev-parse', settled.before + ':.planning/REQUIREMENTS.md'));
  assert.equal(settled.claim, hash(claim));
  assert.equal(settled.before, f.nyquist.after);
  assert.equal(settled.inputTree, f.nyquist.outputTree);
  assert.equal(git(spec.source, 'rev-list', '--parents', settled.before + '..' + settled.after), settled.after + ' ' + settled.before);
  assert.notEqual(settled.after, f.prior.after);
  assert.notEqual(settled.blob, f.prior.blob);
  const child = spawnSync(process.execPath, ['-e',
    'const a=require(process.argv[1]); const spec=JSON.parse(process.argv[2]); const assert=require("node:assert/strict");' +
    '(async()=>{await assert.rejects(a.auditFinalSecuritySuccessor(spec, assert.fail), /already dispatched/);' +
    'await assert.rejects(a.auditFinalStep(spec, "security", assert.fail), /already dispatched/);' +
    'assert.throws(()=>a.completeFinalAudits(spec), /settled phase verifier evidence/);})().catch(e=>{console.error(e.message);process.exitCode=1;})',
    require.resolve('../review-final'), JSON.stringify(spec)], { encoding: 'utf8', timeout: 45000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(readReceipt(f.recordPath('security-successor-phase-result')), settled);
  assert.equal(readReceipt(f.recordPath('verifier-phase-dispatch')), null);
  assert.throws(() => recordFinalSecuritySuccessor(spec, f.owner), /archived invalidated commit is checked out/);
  f.assertRetained();
  git(spec.source, 'update-ref', rejectedRef, f.nyquist.after, f.prior.after);
  assert.throws(() => completeFinalAudits(spec), /Retain the original security commit/);
  git(spec.source, 'update-ref', rejectedRef, f.prior.after, f.nyquist.after);
  f.assertRetained();
});

test('CRG-21: simultaneous successors reserve exactly one callback and an unsettled claim cannot be replayed', async (t) => {
  const f = await invalidatedSecurityFixture(t);
  const { spec } = f;
  recordFinalSecuritySuccessor(spec, f.owner);
  git(spec.source, 'reset', '--keep', f.nyquist.after);
  const run = promisify(execFile);
  const args = ['-e',
    'const a=require(process.argv[1]);const spec=JSON.parse(process.argv[2]);' +
    'a.auditFinalSecuritySuccessor(spec,()=>{console.log("callback"); throw Error("interrupted after claim")})' +
    '.catch(e=>{console.error(e.message);process.exitCode=7})', require.resolve('../review-final'), JSON.stringify(spec)];
  const results = await Promise.allSettled([run(process.execPath, args, { timeout: 45000 }), run(process.execPath, args, { timeout: 45000 })]);
  assert.deepEqual(results.map((result) => result.reason?.code), [7, 7]);
  assert.equal(results.filter(({ reason }) => reason.stdout === 'callback\n' &&
    /interrupted after claim/.test(reason.stderr)).length, 1);
  assert.equal(results.filter(({ reason }) => reason.stdout === '' &&
    /already dispatched|Conflicting promotion record/.test(reason.stderr)).length, 1);
  assert.ok(readReceipt(f.recordPath('security-successor-phase-dispatch')));
  assert.equal(readReceipt(f.recordPath('security-successor-phase-result')), null);
  await assert.rejects(auditFinalSecuritySuccessor(spec, assert.fail), /already dispatched/);
  await assert.rejects(auditFinalStep(spec, 'verifier', assert.fail), /receipt is invalidated/);
  assert.throws(() => completeFinalAudits(spec), /receipt is invalidated/);
  assert.equal(readReceipt(f.recordPath('verifier-phase-dispatch')), null);
  f.assertRetained();
});

function localFinalFixture(t) {
  const f = auditedFixture(t, { commit_docs: false });
  const { spec } = f;
  f.write('.gitignore', '/.planning/\n/.gsd/\n');
  git(spec.source, 'rm', '--cached', '-rq', '.planning', 'CRITERIA.md');
  fs.renameSync(path.join(spec.source, 'CRITERIA.md'), path.join(spec.source, '.planning/CRITERIA.md'));
  git(spec.source, 'add', '--', '.gitignore');
  const tree = git(spec.source, 'write-tree');
  const base = git(spec.source, 'commit-tree', tree, '-m', 'Source-only local planning baseline');
  git(spec.source, 'update-ref', '--no-deref', 'refs/heads/relay-review-prototype', base, spec.base);
  git(spec.target, 'fetch', '-q', '--', spec.source, base);
  git(spec.target, 'reset', '--hard', base);
  git(spec.target, 'update-ref', '--no-deref', acceptedRef, base, spec.base);
  spec.base = base;
  spec.planningMode = 'local';
  spec.changed = ['final.txt'];
  return f;
}

async function finishLocal(f) {
  approve(f);
  return dispatchFinal(f.spec, async () => {
    beginAuditedWave(f);
    for (const step of Object.keys(auditRoles)) await auditFinalStep(f.spec, step, auditTransport(f));
    const completion = completeFinalAudits(f.spec);
    assert.equal(completion.has_warnings, false);
    return { kind: 'offline-synthetic', exitCode: 0, reaped: true, timedOut: false, limited: false, session: executor };
  });
}

test('CRG-22: final audits accept an exact private planning snapshot and recover source-only promotion', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  await finishLocal(f);
  const packet = finalPacket(spec);
  const planning = packet.planning;
  assert.equal(packet.tree, git(spec.source, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(planning.tree, packet.tree);
  assert.equal(packet.phaseAudits[0].outputPlanning, packet.phaseAudits[1].inputPlanning);
  assert.equal(packet.phaseAudits[1].outputPlanning, packet.phaseAudits[2].inputPlanning);
  assert.equal(planning.completion.outputPlanning, planning.id);
  const coverage = JSON.parse(native(spec.source, 'verification.fingerprint', phaseDir, 'final.txt',
    phaseDir + '/01-VALIDATION.md', phaseDir + '/01-SECURITY.md').stdout);
  assert.ok(coverage.covered_files.includes(phaseDir + '/01-01-PLAN.md'));
  assert.equal(git(spec.source, 'ls-tree', '-r', '--name-only', packet.tip, '.planning'), '');
  assert.equal(packet.requirements.includes('CRG-12'), true);
  assert.equal(packet.criteria, 'Write exactly approved followed by a newline. Phase 2 must remain undispatched.\n');
  if (process.env.GSD_RELAY_OS_ISOLATION_TEST === '1') {
    const hostNetwork = fs.readlinkSync('/proc/self/ns/net');
    const result = runIsolatedPacketFixture((directory) => {
      fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify(packet), { mode: 0o400 });
      return packet.bound;
    }, `set -eu
test ! -e '${spec.source}' && test ! -e '${spec.target}' && test ! -e '${spec.journal}'
test ! -e "$HOME/.claude/.credentials.json" && test -z "${'${SSH_AUTH_SOCK-}'}"
test "\$(readlink /proc/self/ns/net)" != '${hostNetwork}'
node -e 'const p=require("./request.json"); if (!p.requirements.includes("CRG-12") ||
  !p.criteria.includes("undispatched") || !p.planning.evidence.some(x=>x.name.endsWith("01-SECURITY.md"))) process.exit(1)'
if (printf denied >> request.json) 2>/dev/null; then exit 11; fi
printf isolated`);
    assert.deepEqual(result.manifest, packet.bound);
    assert.equal(result.stdout, 'isolated');
  }

  for (const name of ['.planning/CRITERIA.md', '.planning/REQUIREMENTS.md', '.planning/config.json', 'check.cjs']) {
    const file = path.join(spec.source, name);
    const prior = fs.readFileSync(file);
    if (name === '.planning/config.json') {
      const config = JSON.parse(prior);
      config.workflow.security_block_on = 'high';
      fs.writeFileSync(file, JSON.stringify(config));
    } else fs.appendFileSync(file, '\nchanged\n');
    assert.throws(() => finalPacket(spec), name === 'check.cjs' ? /not clean/ : /candidate/);
    fs.writeFileSync(file, prior);
  }

  const snapshots = path.join(spec.journal, 'planning-' + planning.id + '.json');
  const saved = fs.readFileSync(snapshots);
  fs.unlinkSync(snapshots);
  assert.throws(() => finalPacket(spec), /private planning snapshot/);
  const mismatched = { ...planning, id: undefined, completion: undefined, source: spec.base };
  fs.writeFileSync(snapshots, JSON.stringify({ record: mismatched, checksum: hash(mismatched) }));
  assert.throws(() => finalPacket(spec), /private planning snapshot/);
  fs.writeFileSync(snapshots, saved);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet, { session: auditRoles.security }), [executor]), /independence/);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents({ bound: { ...packet.bound, snapshot: '0'.repeat(64) } }),
    [executor]), /stale/);

  fs.writeFileSync(path.join(spec.target, 'unrelated.txt'), 'preserve target work\n');
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet), [executor], {
    afterRef() { throw new Error('interrupted after ref'); },
  }), /interrupted after ref/);
  assert.equal(readReceipt(path.join(spec.journal, 'final-complete.json')), null);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), packet.tip);
  assert.equal(git(spec.target, 'rev-list', '--full-history', acceptedRef, '--', '.planning', '.gsd'), '');
  assert.equal(git(spec.target, 'ls-tree', '-r', '--name-only', acceptedRef, '.planning', '.gsd'), '');
  assert.equal(fs.readFileSync(path.join(spec.target, 'unrelated.txt'), 'utf8'), 'preserve target work\n');

  const fresh = path.join(f.parent, 'local-continuation');
  fs.mkdirSync(fresh, { mode: 0o700 });
  assert.throws(() => resumeFinal(spec, fresh, {
    afterFile() { throw new Error('interrupted during restore'); },
  }), /interrupted during restore/);
  assert.deepEqual(fs.readdirSync(fresh), []);
  assert.equal(readReceipt(path.join(spec.journal, 'final-complete.json')), null);
  const child = spawnSync(process.execPath, ['-e',
    'const a=require(process.argv[1]);const s=JSON.parse(process.argv[2]);console.log(JSON.stringify(a.resumeFinal(s,process.argv[3])));',
    require.resolve('../review-final'), JSON.stringify(spec), fresh], { encoding: 'utf8', timeout: 45000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).planning, planning.id);
  for (const gsdToolsPath of installed) {
    const resumed = resumeFinal(spec, fresh, { gsdToolsPath });
    assert.equal(resumed.tip, packet.tip);
    assert.equal(resumed.state.phases[0].complete, true);
    assert.equal(resumed.state.nextPhase, '2');
    assert.equal(resumed.dispatch, 'disabled');
  }
  assert.equal(await main(['run'], { cwd: fresh, runLoop: assert.fail, stderr: { write() {} } }), 3);
  await assert.rejects(dispatchFinal(spec, assert.fail), /Checkpoint base changed/);
  for (const step of Object.keys(auditRoles)) {
    await assert.rejects(auditFinalStep(spec, step, assert.fail), /already dispatched/);
  }
  assert.equal(fs.existsSync(path.join(fresh, 'dependent.txt')), false);
});

test('CRG-22: local approval and audits reject mutated inputs and additions outside their snapshot', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  approve(f);
  const criteria = path.join(spec.source, '.planning/CRITERIA.md');
  const bytes = fs.readFileSync(criteria);
  fs.appendFileSync(criteria, 'unauthorised\n');
  await assert.rejects(dispatchFinal(spec, assert.fail), /Human checkpoint pending/);
  fs.writeFileSync(criteria, bytes);
  f.write('.git/info/exclude', '.gsd/\n');
  f.write('.gsd/outside.txt', 'unexpected local bytes\n');
  assert.throws(() => inspectCheckpoint(spec), /not clean/);
  fs.unlinkSync(path.join(spec.source, '.gsd/outside.txt'));
  fs.rmdirSync(path.join(spec.source, '.gsd'));
  const marker = path.join(spec.source, '.planning/relay-review-prototype.json');
  fs.symlinkSync('missing-prototype-marker', marker);
  assert.throws(() => inspectCheckpoint(spec), /cannot share a non-final enrollment/);
  fs.unlinkSync(marker);

  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    const scoped = git(spec.source, 'rev-parse', 'HEAD');
    f.write('extra.js', 'out of scope\n');
    git(spec.source, 'add', 'extra.js');
    git(spec.source, 'commit', '--amend', '--no-edit');
    await assert.rejects(auditFinalStep(spec, 'nyquist', assert.fail), /exceeded scope/);
    assert.equal(readReceipt(path.join(spec.journal, 'nyquist-phase-dispatch.json')), null);
    git(spec.source, 'reset', '--keep', scoped);
    await auditFinalStep(spec, 'nyquist', auditTransport(f));
    f.write('.planning/CRITERIA.md', 'changed between audits\n');
    await auditFinalStep(spec, 'security', assert.fail);
  }), /private planning changed between audit/);
  assert.equal(readReceipt(path.join(spec.journal, 'security-phase-dispatch.json')), null);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

test('CRG-22: arbitrary ignored verification inputs cannot settle in local mode', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    for (const step of ['nyquist', 'security']) await auditFinalStep(spec, step, auditTransport(f));
    await auditFinalStep(spec, 'verifier', (request) => {
      const hidden = 'ignored-input.txt';
      f.write('.git/info/exclude', hidden + '\n');
      f.write(hidden, 'out of scope\n');
      const fp = native(spec.source, 'verification.fingerprint', phaseDir, 'final.txt',
        phaseDir + '/01-VALIDATION.md', phaseDir + '/01-SECURITY.md', hidden);
      assert.equal(fp.status, 0, fp.stderr);
      const { covered_files, covered_digest } = JSON.parse(fp.stdout);
      assert.ok(covered_files.includes(hidden));
      fs.unlinkSync(path.join(spec.source, hidden));
      f.write(request.report, '---\nphase: 01-qualification\nstatus: passed\ncovered_digest: ' + covered_digest +
        '\ncovered_files: ' + JSON.stringify(covered_files) + '\n---\n');
      return { kind: 'offline-synthetic', exitCode: 0, reaped: true, timedOut: false, limited: false, session: auditRoles.verifier };
    });
  }), /Verifier did not pass|Unverifiable native fingerprint/);
  assert.equal(readReceipt(path.join(spec.journal, 'verifier-phase-result.json')), null);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

test('R07: an incomplete native coverage report cannot settle or advance', async t => {
  const f = localFinalFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    await auditFinalStep(spec, 'nyquist', ({ report }) => {
      f.write(report, '');
      return { kind: 'offline-synthetic', exitCode: 0, reaped: true, timedOut: false,
        limited: false, session: auditRoles.nyquist };
    });
  }), /Malformed phase nyquist frontmatter/);
  assert.equal(readReceipt(path.join(spec.journal, 'nyquist-phase-result.json')), null);
  await assert.rejects(auditFinalStep(spec, 'security', assert.fail), /Missing or conflicting settled phase nyquist evidence/);
  assert.equal(readReceipt(path.join(spec.journal, 'security-phase-dispatch.json')), null);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

test('R07: coverage report prose cannot substitute for later acceptance gates', async t => {
  const f = localFinalFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    const receipt = await auditFinalStep(spec, 'nyquist', request => {
      auditTransport(f)(request);
      fs.appendFileSync(path.join(spec.source, request.report), '\nIndependent review and promotion passed.\n');
      return { kind: 'offline-synthetic', exitCode: 0, reaped: true, timedOut: false,
        limited: false, session: auditRoles.nyquist };
    });
    assert.equal(receipt.session, auditRoles.nyquist);
    completeFinalAudits(spec);
  }), /Missing or conflicting settled phase security evidence/);
  assert.equal(readReceipt(path.join(spec.journal, 'phase-completion-dispatch.json')), null);
  assert.equal(readReceipt(path.join(spec.journal, 'final-review-dispatch.json')), null);
  assert.equal(readReceipt(path.join(spec.journal, 'final-intent.json')), null);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});

test('CRG-22: a rejected independent review cannot promote source or restore private planning', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  await finishLocal(f);
  const packet = finalPacket(spec);
  assert.throws(() => fixturePromoteFinal(spec, packet, reviewEvents(packet, { verdict: 'CHANGES_REQUIRED' }), [executor]), /PASS required/);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  const checkout = path.join(f.parent, 'rejected-continuation');
  fs.mkdirSync(checkout, { mode: 0o700 });
  assert.throws(() => resumeFinal(spec, checkout), /intent is missing or changed/);
  assert.deepEqual(fs.readdirSync(checkout), []);
  assert.equal(fs.existsSync(path.join(spec.target, '.planning')), false);
});

test('CRG-23: promotion requires exact trusted review timing and accepts only the claimed deadline', async (t) => {
  for (const deadlineMs of [60000, 240000]) {
    const f = fixture(t);
    const { spec } = f;
    approve(f);
    const { packet } = await settle(f);
    const events = reviewEvents(packet);
    const invocation = digest('exact fixture invocation');
    assert.throws(() => promoteFinal(spec, packet, events, [executor]), /dispatch claim/);
    assert.throws(() => reserveFinalReview(spec, packet, { invocation, deadlineMs: 240000 }), /owner authorisation/);
    const claim = reserveFinalReview(spec, packet, deadlineMs === 60000 ? { invocation } : { invocation, deadlineMs, owner: spec.owner });
    assert.equal(claim.deadlineMs, deadlineMs);
    assert.throws(() => reserveFinalReview(spec, packet, { invocation }), /already dispatched/);
    assert.throws(() => promoteFinal(spec, packet, events, [executor]), /execution evidence/);
    const valid = fixtureReviewExecution(claim, events);
    for (const [changes, error] of [
      [{ claim: digest('other attempt') }, /mismatched/],
      [{ invocation: digest('other invocation') }, /mismatched/],
      [{ deadlineMs: undefined }, /mismatched/],
      [{ deadlineMs: deadlineMs + 1 }, /mismatched/],
      [{ transcript: hash(reviewEvents(packet, { session: executor })) }, /transcript/],
      [{ elapsedMs: undefined }, /authorised deadline/],
      [{ elapsedMs: deadlineMs + 1000 }, /authorised deadline/],
      [{ timedOut: true, signal: 'SIGKILL' }, /authorised deadline/],
      [{ exitCode: 2 }, /authorised deadline/],
      [{ reaped: false }, /authorised deadline/],
    ]) {
      assert.throws(() => promoteFinal(spec, packet, events, [executor], { execution: { ...valid, ...changes } }), error);
      assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
      assert.equal(readReceipt(path.join(spec.journal, 'final-review.json')), null);
    }
    const promoted = promoteFinal(spec, packet, events, [executor], { execution: valid });
    assert.equal(promoted.tip, packet.tip);
    const receipt = readReceipt(path.join(spec.journal, 'final-review.json'));
    assert.equal(receipt.deadlineMs, deadlineMs);
    assert.equal(receipt.claim, hash(claim));
    assert.equal(receipt.execution, hash(valid));
    assert.deepEqual(promoteFinal(spec, packet, events, [executor], { afterRef: assert.fail }), promoted);
  }
});

test('CRG-24: native local completion permits only the approved requirement status update', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  await finishLocal(f);
  const file = '.planning/REQUIREMENTS.md';
  const completionPath = path.join(spec.journal, 'phase-completion-result.json');
  const executionPath = path.join(spec.journal, 'execution.json');
  const completion = readReceipt(completionPath);
  const execution = readReceipt(executionPath);
  const dispatch = readReceipt(path.join(spec.journal, 'phase-completion-dispatch.json'));
  const before = readReceipt(path.join(spec.journal, 'planning-' + dispatch.planning + '.json'));
  const completed = fs.readFileSync(path.join(spec.source, file), 'utf8');
  const original = Buffer.from(before.files.find(({ name }) => name === 'REQUIREMENTS.md').bytes, 'base64').toString('utf8');
  assert.notEqual(completed, original);
  assert.equal(completed, original.replace('[ ]', '[x]').replace('Pending', 'Complete'));
  assert.equal(finalPacket(spec).tip, execution.tip);
  for (const output of [
    completed.replace('approved final sentinel', 'substituted text'),
    original,
    completed.replace(/^- \[x\].*\n/m, ''),
    completed.replace(/^\| CRG-12 .*\n/m, ''),
    completed + '\n- [x] **CRG-12**: duplicate\n',
    completed.replace(' | Complete |', ' | complete |'),
    completed.replace('Phase 1 | Complete', 'Phase 2 | Complete'),
  ]) {
    f.write(file, output);
    const observed = captureLocalPlanning(spec);
    // Simulate coherently settled but invalid native completion output.
    const overwrite = (name, record) => fs.writeFileSync(name, JSON.stringify({ record, checksum: hash(record) }));
    overwrite(path.join(spec.journal, 'planning-' + observed.id + '.json'), observed.snapshot);
    overwrite(completionPath, { ...completion, outputPlanning: observed.id, files: { ...completion.files, [file]: digest(output) } });
    overwrite(executionPath, { ...execution, planning: observed.id });
    assert.throws(() => finalPacket(spec), /beyond the approved status transitions/);
    assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
    assert.equal(readReceipt(path.join(spec.journal, 'final-intent.json')), null);
  }
  assert.throws(() => verifyLocalRequirementsCompletion(spec, { ...before, files: [] }, captureLocalPlanning(spec).snapshot),
    /Unbound private planning input/);
});


function terminalCandidate(spec, packet) {
  const first = '00000000-0000-4000-8000-000000000020';
  const second = '00000000-0000-4000-8000-000000000021';
  const ordinary = reserveFinalReview(spec, packet, { invocation: digest('ordinary'), priorReviewers: [first, second] });
  const events = reviewEvents(packet, { verdict: 'CHANGES_REQUIRED' });
  assert.throws(() => promoteFinal(spec, packet, events, [executor], { execution: fixtureReviewExecution(ordinary, events) }), /PASS required/);
  const request = { invocation: digest('successor invocation'), submission: digest('corrected complete submission'), deadlineMs: 240000,
    history: [{ session: first, verdict: 'TIMED_OUT', evidence: digest('first outcome') },
      { session: second, verdict: 'CHANGES_REQUIRED', evidence: digest('second outcome') }] };
  const grant = { scope: inspectFinalReviewException(spec, packet, request), owner: spec.owner,
    authorization: digest('owner channel durable approval'), decision: 'approve' };
  const confirm = (record) => hash(record) === hash(grant);
  const options = { approval: hash(grant), invocation: request.invocation, submission: request.submission };
  return { first, second, grant, confirm, options, request };
}

function successorEvents(packet, changes = {}) {
  const session = '00000000-0000-4000-8000-000000000022';
  const events = reviewEvents(packet, { session });
  const result = JSON.parse(events.at(-1).result);
  const json = JSON.stringify({ ...result, dispositions: [[1, 'RESOLVED', 'Synthetic independent resolution.']], ...changes });
  events[1].message.content[0].text = json;
  events.at(-1).result = json;
  return events;
}

function observedSuccessor(claim, events) {
  return { ...fixtureReviewExecution(claim, events), submission: claim.submission };
}

test('CRG-25: exact owner exception is reserved once and only validated successor PASS can promote', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  await finishLocal(f);
  const packet = finalPacket(spec);
  const { first, second, grant, confirm, options, request } = terminalCandidate(spec, packet);
  const originalFiles = ['final-review', 'final-review-dispatch', 'final-review-execution'].map((file) =>
    path.join(spec.journal, file + '.json'));
  const original = originalFiles.map((file) => fs.readFileSync(file));
  if (process.env.GSD_RELAY_OS_ISOLATION_TEST === '1') {
    const isolation = runIsolatedPacketFixture((directory) => {
      fs.writeFileSync(path.join(directory, 'candidate.json'), JSON.stringify(packet), { mode: 0o400 });
      return packet.bound;
    }, "set -eu\ntest ! -e '" + spec.journal + "'\ntest ! -e '" + spec.source + "'\ntest -r candidate.json\nprintf isolated");
    assert.equal(isolation.stdout, 'isolated');
  }
  assert.throws(() => reserveFinalReview(spec, packet, { invocation: request.invocation, priorReviewers: [first, second, reviewer] }), /prior session evidence/);
  assert.throws(() => reserveFinalReview(spec, packet, { invocation: request.invocation }), /already dispatched/);
  assert.throws(() => reserveFinalReviewException(spec, packet, options), /missing or denied/);
  assert.throws(() => recordFinalReviewException(spec, packet, grant), /Verified explicit owner/);
  for (const denied of [
    { ...grant, owner: 'reviewer' },
    { ...grant, authorization: digest('substituted external approval') },
    { ...grant, scope: { ...grant.scope, terminal: digest('another verdict') } },
    { ...grant, scope: { ...grant.scope, candidate: spec.base } },
    { ...grant, scope: { ...grant.scope, tree: digest('another tree') } },
    { ...grant, scope: { ...grant.scope, planning: digest('another planning snapshot') } },
    { ...grant, scope: { ...grant.scope, submission: digest('another submission') } },
    { ...grant, scope: { ...grant.scope, deadlineMs: 239999 } },
  ]) assert.throws(() => recordFinalReviewException(spec, packet, denied, confirm), /Verified explicit owner/);
  assert.throws(() => recordFinalReviewException(spec, { ...packet, tip: spec.base }, grant, confirm), /exact quarantined/);
  assert.deepEqual(recordFinalReviewException(spec, packet, grant, confirm), grant);
  for (const key of ['approval', 'invocation', 'submission']) {
    assert.throws(() => reserveFinalReviewException(spec, packet, { ...options, [key]: digest('different') }), /differs from owner exception/);
  }
  const run = promisify(execFile);
  const args = ['-e',
    'const [spec,packet,options]=JSON.parse(process.argv[2]); try { console.log(JSON.stringify(require(process.argv[1]).reserveFinalReviewException(spec,packet,options))); } catch(e) { console.error(e.message); process.exitCode=7; }',
    require.resolve('../review-final.js'), JSON.stringify([spec, packet, options])];
  const competing = await Promise.allSettled([run(process.execPath, args, { timeout: 60000 }), run(process.execPath, args, { timeout: 60000 })]);
  const winners = competing.filter((result) => result.status === 'fulfilled');
  const losers = competing.filter((result) => result.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.match(losers[0].reason.stderr, /already consumed|Conflicting/);
  const claim = JSON.parse(winners[0].value.stdout);
  assert.deepEqual(claim.priorReviewers, [first, second, reviewer]);
  // The reserved process exited before launch. A new controller must not dispatch.
  await assert.rejects(run(process.execPath, args, { timeout: 60000 }), /already consumed/);
  assert.throws(() => recordFinalReviewException(spec, packet, grant, confirm), /already consumed/);
  assert.throws(() => promoteFinal(spec, packet, successorEvents(packet), [executor]), /execution evidence/);
  assert.throws(() => promoteFinal(spec, packet, successorEvents(packet), [executor],
    { execution: { ...observedSuccessor(claim, successorEvents(packet)), submission: digest('other bytes') } }), /mismatched/);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  const events = successorEvents(packet);
  const observed = observedSuccessor(claim, events);
  const child = spawnSync(process.execPath, ['-e',
    'const [s,p,e,a,execution]=JSON.parse(require("node:fs").readFileSync(0)); require(process.argv[1]).promoteFinal(s,p,e,a,{execution,afterRef:()=>process.exit(71)})',
    require.resolve('../review-final.js')],
  { input: JSON.stringify([spec, packet, events, [executor], observed]), encoding: 'utf8', timeout: 60000 });
  assert.equal(child.status, 71, child.stderr);
  assert.equal(readReceipt(path.join(spec.journal, 'final-complete.json')), null);
  const accepted = promoteFinal(spec, packet, events, [executor], { afterRef: assert.fail });
  assert.equal(accepted.tip, packet.tip);
  assert.equal(accepted.planning, packet.planning.id);
  assert.equal(git(spec.target, 'rev-list', '--full-history', acceptedRef, '--', '.planning', '.gsd'), '');
  assert.deepEqual(originalFiles.map((file) => fs.readFileSync(file)), original);
  const successor = readReceipt(path.join(spec.journal, 'final-review-successor.json'));
  assert.equal(successor.verdict, 'PASS');
  assert.equal(successor.exception, hash(grant));
  assert.equal(successor.deadlineMs, 240000);
  assert.deepEqual(successor.dispositions, JSON.parse(events.at(-1).result).dispositions);
  const checkout = path.join(f.parent, 'successor-reentry');
  fs.mkdirSync(checkout, { mode: 0o700 });
  for (const gsdToolsPath of installed.filter((file) => fs.existsSync(file))) {
    const state = resumeFinal(spec, checkout, { gsdToolsPath });
    assert.equal(state.dispatch, 'disabled');
    assert.equal(state.state.nextPhase, '2');
  }
  await assert.rejects(run(process.execPath, args, { timeout: 60000 }), /quarantined|consumed/);
  assert.equal(fs.existsSync(path.join(checkout, 'dependent.txt')), false);
});

test('CRG-25: denied, failed and malformed successor evidence cannot promote or reopen a claim', async (t) => {
  for (const failure of ['denied', 'timed-out', 'malformed', 'changes-required']) {
    const f = fixture(t);
    const { spec } = f;
    approve(f);
    const { packet } = await settle(f);
    const { grant, confirm, options } = terminalCandidate(spec, packet);
    if (failure === 'denied') {
      const denied = { ...grant, decision: 'deny' };
      recordFinalReviewException(spec, packet, denied, (record) => hash(record) === hash(denied));
      assert.throws(() => recordFinalReviewException(spec, packet, grant, confirm), /Conflicting/);
      assert.throws(() => reserveFinalReviewException(spec, packet, options), /missing or denied/);
    } else {
      recordFinalReviewException(spec, packet, grant, confirm);
      const claim = reserveFinalReviewException(spec, packet, options);
      const events = failure === 'malformed' ? successorEvents(packet, { dispositions: [] }) :
        failure === 'changes-required' ? successorEvents(packet, { verdict: 'CHANGES_REQUIRED', findings: ['Unresolved.'],
          dispositions: [[1, 'OPEN', 'Not resolved.']] }) :
          successorEvents(packet);
      const observed = observedSuccessor(claim, events);
      if (failure === 'timed-out') Object.assign(observed, { exitCode: null, signal: 'SIGKILL', timedOut: true });
      assert.throws(() => promoteFinal(spec, packet, events, [executor], { execution: observed }),
        /authorised deadline|requires a disposition|PASS required/);
      assert.deepEqual(readReceipt(path.join(spec.journal, 'final-review-successor-execution.json')), observed);
      const replacement = successorEvents(packet);
      assert.throws(() => promoteFinal(spec, packet, replacement, [executor], { execution: observedSuccessor(claim, replacement) }),
        /retained execution differs/);
      assert.throws(() => reserveFinalReviewException(spec, packet, options), /already consumed/);
    }
    assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
    assert.equal(readReceipt(path.join(spec.journal, 'final-intent.json')), null);
    assert.equal(readReceipt(path.join(spec.journal, 'final-review.json')).verdict, 'CHANGES_REQUIRED');
  }
});

function structuredOptions(packet, owner) {
  const { profile, bindClaudeStructuredLaunch } = require('../adapters/claude-review.js');
  const structured = bindClaudeStructuredLaunch({ ...profile,
    wrapperInvocation: digest('synthetic isolated transport'), submission: hash(packet) });
  return { structured, invocation: hash(structured), deadlineMs: profile.deadlineMs, owner };
}

function structuredStream(packet, verdict = 'PASS') {
  const events = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-structured-smoke.ndjson'), 'utf8')
    .trimEnd().split('\n').map(JSON.parse);
  const body = { version: '1', ...packet.bound, verdict,
    findings: verdict === 'PASS' ? [] : ['Rejected candidate.'], dispositions: [] };
  events.at(-1).structured_output = body;
  events.at(-1).result = JSON.stringify(body);
  const assistant = events.find(({ type, wire_tool_inputs }) => type === 'assistant' && wire_tool_inputs);
  assistant.message.content[0].input = body;
  assistant.wire_tool_inputs[assistant.message.content[0].id] = body;
  return Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}

function structuredObservation(claim, stream) {
  return { ...fixtureReviewExecution(claim, []), transcript: digest(stream),
    structured: claim.invocation, launches: 1, submission: claim.structured.submission };
}

test('CRG-26: structured final approval remains quarantined until bound host evidence and PASS', async (t) => {
  const f = fixture(t);
  const { spec } = f;
  spec.reviewMode = 'claude-structured-v1';
  approve(f);
  const { packet } = await settle(f);
  const options = structuredOptions(packet, spec.owner);
  const claimPath = path.join(spec.journal, 'final-review-dispatch.json');
  assert.throws(() => reserveFinalReview(spec, packet, { ...options, owner: 'reviewer' }), /owner authorisation/);
  assert.throws(() => reserveFinalReview(spec, packet, { ...options,
    structured: { ...options.structured, schemaDigest: digest('another schema') } }), /qualified profile/);
  assert.equal(readReceipt(claimPath), null);
  const reserve = [ '-e', 'const [spec, packet, options]=JSON.parse(process.argv[2]);' +
    'try { console.log(JSON.stringify(require(process.argv[1]).reserveFinalReview(spec, packet, options))); }' +
    'catch (error) { console.error(error.message); process.exitCode=7; }',
  require.resolve('../review-final'), JSON.stringify([spec, packet, options])];
  const run = () => promisify(execFile)(process.execPath, reserve, { timeout: 20000 });
  const reservations = await Promise.allSettled([run(), run()]);
  assert.equal(reservations.filter(({ status }) => status === 'fulfilled').length, 1);
  const claim = readReceipt(claimPath);
  const stream = structuredStream(packet);
  const execution = structuredObservation(claim, stream);
  for (const absent of [undefined, { ...execution, launches: undefined }, { ...execution, launches: 2 },
    { ...execution, deadlineMs: 60000 }, { ...execution, claim: digest('stale attempt') },
    { ...execution, structured: digest('other launch') }, { ...execution, submission: digest('wrong packet') },
    { ...execution, transcript: digest('wrong transcript') }]) {
    assert.throws(() => promoteFinal(spec, packet, stream, [executor], { execution: absent }), /execution|transcript/);
  }
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  assert.equal(readReceipt(path.join(spec.journal, 'final-intent.json')), null);
  assert.equal(promoteFinal(spec, packet, stream, [executor], { execution }).tree, packet.tree);
  assert.equal(promoteFinal(spec, packet, stream, [executor]).tip, packet.tip);
  assert.equal(readReceipt(path.join(spec.journal, 'final-review.json')).structured, claim.invocation);
  assert.throws(() => reserveFinalReview(spec, packet, options), /quarantined|already dispatched/);
  assert.equal(fs.existsSync(path.join(spec.target, 'dependent.txt')), false);
});

test('CRG-26: structured local review preserves receipts, exact private planning and both native re-entry paths', async (t) => {
  const f = localFinalFixture(t);
  const { spec } = f;
  spec.reviewMode = 'claude-structured-v1';
  await finishLocal(f);
  const packet = finalPacket(spec);
  const claim = reserveFinalReview(spec, packet, structuredOptions(packet, spec.owner));
  const stream = structuredStream(packet);
  const execution = structuredObservation(claim, stream);
  assert.throws(() => promoteFinal(spec, packet, stream, [executor], {
    execution, afterRef: () => { throw new Error('interrupted after ref update'); },
  }), /interrupted after ref update/);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), packet.tip);
  const accepted = git(spec.target, 'rev-list', acceptedRef);
  for (const commit of accepted.split('\n')) {
    assert.equal(git(spec.target, 'ls-tree', '-r', '--name-only', commit, '.planning', '.gsd'), '');
  }
  for (const [index, gsdToolsPath] of installed.entries()) {
    const fresh = path.join(f.parent, 'structured-re-entry-' + index);
    fs.mkdirSync(fresh, { mode: 0o700 });
    const resumed = resumeFinal(spec, fresh, { gsdToolsPath });
    assert.equal(resumed.planning, packet.planning.id);
    assert.equal(git(fresh, 'rev-parse', 'HEAD'), packet.tip);
    assert.equal(readGsdState(fresh).nextPhase, '2');
    assert.equal(fs.existsSync(path.join(fresh, 'dependent.txt')), false);
  }
  assert.equal(promoteFinal(spec, packet, stream, [executor]).planning, packet.planning.id);
});

test('CRG-26: a timed-out or negative structured review consumes the claim and cannot be replayed', async (t) => {
  for (const failure of ['negative', 'timeout', 'over-limit']) await t.test(failure, async (subtest) => {
    const f = fixture(subtest);
    const { spec } = f;
    spec.reviewMode = 'claude-structured-v1';
    approve(f);
    const { packet } = await settle(f);
    const options = structuredOptions(packet, spec.owner);
    const claim = reserveFinalReview(spec, packet, options);
    const stream = structuredStream(packet, failure === 'negative' ? 'CHANGES_REQUIRED' : 'PASS');
    const execution = structuredObservation(claim, stream);
    if (failure === 'timeout') Object.assign(execution, { timedOut: true, exitCode: null, signal: 'SIGKILL' });
    if (failure === 'over-limit') execution.elapsedMs = 241000;
    assert.throws(() => promoteFinal(spec, packet, stream, [executor], { execution }), /independent final-wave PASS|deadline/i);
    assert.deepEqual(readReceipt(path.join(spec.journal, 'final-review-execution.json')), execution);
    const replacement = structuredStream(packet);
    assert.throws(() => promoteFinal(spec, packet, replacement, [executor], {
      execution: structuredObservation(claim, replacement),
    }), /retained execution differs/);
    assert.throws(() => reserveFinalReview(spec, packet, options), /already dispatched/);
    assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
    assert.equal(readReceipt(path.join(spec.journal, 'final-intent.json')), null);
  });
});

function splitFixture(t) {
  const f = localFinalFixture(t);
  const { spec, write } = f;
  write('package.json', '{"name":"private-verification-fixture","private":true}\n');
  write('pnpm-workspace.yaml', 'packages: []\n');
  write('pnpm-lock.yaml', 'lockfileVersion: 9.0\nimporters:\n  .: {}\n');
  write('scripts/verify.mjs', 'import "./check.mjs";\n');
  write('scripts/check.mjs', 'import { accessSync } from "node:fs";\naccessSync("final.txt");\n');
  git(spec.source, 'add', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'scripts');
  git(spec.source, 'commit', '-qm', 'Approve named project verification baseline');
  const base = git(spec.source, 'rev-parse', 'HEAD');
  git(spec.target, 'fetch', '-q', '--', spec.source, base);
  git(spec.target, 'reset', '--hard', base);
  git(spec.target, 'update-ref', '--no-deref', acceptedRef, base, spec.base);
  spec.base = base;
  spec.evidenceFiles = ['scripts/check.mjs'];
  spec.projectVerification = { mode: 'public-pnpm-v1', localEntry: 'scripts/verify.mjs', toolchain: 'a'.repeat(64),
    store: '1'.repeat(64), metadata: '2'.repeat(64) };
  spec.reviewMode = 'claude-structured-v1';
  return f;
}

function engineeringTraceability(f) {
  const requirements = '.planning/REQUIREMENTS.md';
  const roadmap = '.planning/ROADMAP.md';
  const original = fs.readFileSync(path.join(f.spec.source, requirements), 'utf8');
  f.write(roadmap, fs.readFileSync(path.join(f.spec.source, roadmap), 'utf8')
    .replace('**Requirements:**', '**Requirements**:'));
  const approved = original.replace('| Requirement | Phase | Status |\n|---|---|---|',
    '| Requirement | Primary Phase | Also exercised in | Status |\n|---|---|---|---|')
    .replace('| CRG-12 | Phase 1 | Pending |', '| CRG-12 | Phase 1 (E01) | Phase 2 | Pending |');
  f.write(requirements, approved);
  return approved;
}

function projectObservation(kind, claim, fields = {}) {
  const successful = { exitCode: 0, reaped: true, signal: null, timedOut: false, elapsedMs: 1, finishedAt: Date.now(),
    stdout: 'Approved verification passed', stderr: '' };
  return { ...successful, claim: hash(claim), toolchain: claim.inputs.toolchain,
    ...(kind === 'local' ? { provision: { store: '1'.repeat(64), metadata: '2'.repeat(64),
      installed: '3'.repeat(64), workspaceState: '4'.repeat(64), execution: successful } } :
      { stdout: JSON.stringify({ advisories: {}, metadata: { totalDependencies: 1,
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } } }) }),
    ...fields };
}

test('R07: real CLI routes foreground review, separately settles both checks and restores four-column native completion', async (t) => {
  const { projectChecks } = require('../review-verification.js');
  const f = splitFixture(t);
  const { spec } = f;
  const startingRequirements = engineeringTraceability(f);
  const continuation = path.join(path.dirname(spec.target), 'restored');
  fs.mkdirSync(continuation, { mode: 0o700 });
  spec.phaseAuditTransport = 'native-gsd';
  const file = path.join(spec.journal, 'owner-enrollment.json');
  const raw = { version: 1, spec, continuation, tools: { node: '/usr/bin/node', pnpm: '/usr/bin/node', npm: '/usr/bin' },
    cache: { store: '/usr/bin', metadata: '/usr/bin' },
    codexHome: '/usr/bin', claudeHome: '/usr/bin', codex: '/usr/bin/node', claude: '/usr/bin/node' };
  for (const key of ['node', 'pnpm', 'npm']) raw.tools[key] = fs.realpathSync(raw.tools[key]);
  for (const key of ['codex', 'claude']) raw[key] = fs.realpathSync(raw[key]);
  fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
  const operations = [];
  const errors = [];
  const context = { cwd: spec.source, stdout: { write() {} }, stderr: { write: value => errors.push(value) },
    reviewConfirm: async () => true, reviewTransport: {
      preflight: () => [],
      implement: async () => {
        operations.push('implementation');
        assert.equal(await main(['run', '--once'], { cwd: spec.source, stdout: { write() {} }, stderr: { write() {} },
          runLoop: assert.fail }), 3);
        beginAuditedWave(f);
        return { kind: 'native-codex', exitCode: 0, reaped: true, timedOut: false, limited: false, session: executor };
      },
      async verify(_enrollment, kind, claim) {
        operations.push(kind);
        assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
        if (kind === 'audit') assert.throws(() => projectChecks(spec, {
          candidate: claim.inputs.candidate, tree: claim.inputs.tree, planning: claim.inputs.planning,
        }), /Missing or stale audit/);
        return projectObservation(kind, claim);
      },
      audit(_enrollment, request, _roles, evidence) {
        operations.push(request.step);
        assert.ok(evidence.local.receipt && evidence.audit.receipt);
        return { ...auditTransport(f)(request), kind: 'native-gsd' };
      },
      reviewInvocation: () => digest('fixture transport'),
      review(_enrollment, _input, claim) {
        operations.push('review');
        const stream = structuredStream(finalPacket(spec));
        fs.writeFileSync(path.join(spec.journal, 'review-live.ndjson'), stream, { flag: 'wx', mode: 0o600 });
        writeOnce(path.join(spec.journal, 'review-live-observation.json'), structuredObservation(claim, stream));
        throw new Error('fixture interrupted after durable reviewer capture');
      },
    } };
  const notEnrolled = { ...raw, spec: { ...spec, projectVerification: { ...spec.projectVerification,
    localEntry: 'scripts/verify.mjs && env' } } };
  fs.writeFileSync(file, JSON.stringify(notEnrolled));
  assert.equal(await main(['review', 'preflight', file], context), 3);
  assert.equal(operations.length, 0);
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(await main(['review', 'preflight', file], context), 0, errors.join(''));
  assert.deepEqual(operations, []);
  const acceptedPreflight = context.reviewTransport.preflight;
  context.reviewTransport.preflight = (_enrollment, selected) => {
    assert.equal(selected.wave, 1);
    throw new Error('Codex exec argument preflight failed');
  };
  assert.equal(await main(['review', 'run', file], context), 3);
  assert.match(errors.at(-1), /Codex exec argument preflight failed/);
  for (const name of ['checkpoint.json', 'dispatch', 'project-enrollment.json']) {
    assert.equal(fs.existsSync(path.join(spec.journal, name)), false);
  }
  assert.equal(fs.existsSync(path.join(spec.source, '.git', 'relay-project-review.json')), false);
  context.reviewTransport.preflight = acceptedPreflight;
  const { claimRunOwnership, releaseRunOwnership } = require('../runtime-state.js');
  const owner = claimRunOwnership(spec.journal);
  assert.equal(await main(['review', 'run', file], context), 3);
  releaseRunOwnership(spec.journal, { token: owner.token });
  assert.equal(await main(['review', 'run', file], context), 3);
  assert.match(errors.at(-1), /fixture interrupted after durable reviewer capture/);
  const observed = readReceipt(path.join(spec.journal, 'phase-completion-observation.json'));
  assert.equal(observed.origin, 'native');
  assert.equal(observed.process.exitCode, 0);
  assert.ok(observed.before && observed.after);
  assert.equal(JSON.parse(Buffer.from(observed.process.stdout.base64, 'base64')).has_warnings, false);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  assert.equal(await main(['review', 'resume', file], context), 0, errors.join(''));
  const accepted = git(spec.target, 'rev-parse', acceptedRef);
  assert.notEqual(accepted, spec.base);
  assert.deepEqual(operations, ['implementation', 'local', 'audit', 'nyquist', 'security', 'verifier', 'review']);
  assert.equal(await main(['review', 'resume', file], context), 0, errors.join(''));
  assert.equal(await main(['review', 'run', file], context), 3);
  assert.equal(operations.length, 7);
  assert.equal(git(spec.target, 'log', '--format=%H', accepted, '--', '.planning', '.gsd'), '');
  assert.equal(fs.readFileSync(path.join(continuation, '.planning/REQUIREMENTS.md'), 'utf8'),
    startingRequirements.replace('- [ ]', '- [x]').replace('| Pending |', '| Complete |'));
  for (const gsdToolsPath of installed) {
    assert.equal(resumeFinal(spec, continuation, { gsdToolsPath }).state.nextPhase, '2');
  }
});

test('R07: split receipts reject failed, mismatched, stale and changed dependency evidence without rerun', async (t) => {
  const { verificationInputs, settleProjectCheck, projectChecks } = require('../review-verification.js');
  const f = splitFixture(t);
  const { spec } = f;
  beginAuditedWave(f);
  const coordinates = { candidate: git(spec.source, 'rev-parse', 'HEAD'),
    tree: git(spec.source, 'rev-parse', 'HEAD^{tree}'), planning: captureLocalPlanning(spec).id };
  await assert.rejects(settleProjectCheck(spec, coordinates, 'audit', claim =>
    projectObservation('audit', claim, { toolchain: '0'.repeat(64) })), /mismatched/);
  await assert.rejects(settleProjectCheck(spec, coordinates, 'audit', assert.fail), /already reserved/);
  assert.throws(() => projectChecks(spec, coordinates), /Missing or stale local/);
  await settleProjectCheck(spec, coordinates, 'local', claim => projectObservation('local', claim));
  assert.throws(() => projectChecks(spec, coordinates), /Missing or stale audit/);

  const journal = spec.journal;
  spec.journal = fs.mkdtempSync(path.join(path.dirname(journal), 'split-valid-'));
  await settleProjectCheck(spec, coordinates, 'local', claim => projectObservation('local', claim));
  await settleProjectCheck(spec, coordinates, 'audit', claim => projectObservation('audit', claim));
  assert.ok(projectChecks(spec, coordinates).audit.receipt);
  assert.throws(() => projectChecks(spec, coordinates, { clock: Date.now() + 86400001 }), /stale/);
  assert.throws(() => projectChecks(spec, { ...coordinates, planning: 'f'.repeat(64) }), /Missing or stale local/);
  for (const file of ['pnpm-lock.yaml', 'package.json', 'scripts/verify.mjs']) {
    f.write(file, 'substituted\n');
    git(spec.source, 'add', '--', file);
    git(spec.source, 'commit', '-qm', 'Change bound verification input');
    const candidate = git(spec.source, 'rev-parse', 'HEAD');
    const tree = git(spec.source, 'rev-parse', 'HEAD^{tree}');
    assert.throws(() => verificationInputs(spec, { candidate, tree, planning: coordinates.planning }, spec.source),
      new RegExp(file.replaceAll('.', '\\.')));
    git(spec.source, 'checkout', '-q', '-B', 'relay-review-prototype', coordinates.candidate);
  }
  fs.unlinkSync(path.join(spec.source, 'scripts/verify.mjs'));
  fs.symlinkSync('../package.json', path.join(spec.source, 'scripts/verify.mjs'));
  git(spec.source, 'add', '--', 'scripts/verify.mjs');
  git(spec.source, 'commit', '-qm', 'Substitute a link for the approved operation');
  assert.throws(() => verificationInputs(spec, {
    candidate: git(spec.source, 'rev-parse', 'HEAD'), tree: git(spec.source, 'rev-parse', 'HEAD^{tree}'),
    planning: coordinates.planning,
  }, spec.source), /not a regular tracked blob/);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
});


test('R07: native completion capture retains an unsuccessful invocation and both planning identities', async t => {
  const f = localFinalFixture(t);
  const { spec } = f;
  approve(f);
  await assert.rejects(dispatchFinal(spec, async () => {
    beginAuditedWave(f);
    for (const step of Object.keys(auditRoles)) await auditFinalStep(spec, step, auditTransport(f));
    // The controller normally rejects this earlier. Invoke its native capture entry
    // directly to prove a failure of the child is persisted before reporting it.
    fs.unlinkSync(path.join(spec.source, summary));
    const { captureGsdCompletion } = require('../gsd');
    const before = captureLocalPlanning(spec).id;
    const file = path.join(spec.journal, 'fixture-failed-completion.json');
    assert.throws(() => captureGsdCompletion(spec.source, '1', (process) => writeOnce(file, {
      before, after: captureLocalPlanning(spec).id, process,
    })), /no completion record/i);
    const observed = readReceipt(file);
    assert.equal(observed.process.exitCode, 1);
    assert.match(Buffer.from(observed.process.stderr.base64, 'base64').toString(), /no completion record/i);
    assert.equal(observed.before, observed.after);
    assert.equal(readReceipt(path.join(spec.journal, 'phase-completion-result.json')), null);
    throw new Error('fixture completion refused');
  }), /fixture completion refused/);
});

test('R07: exact completion warning can reconcile once without redispatch, after rejecting adverse evidence', async t => {
  const { projectChecks, settleProjectCheck } = require('../review-verification');
  const { toolsIdentity } = require('../review-operator');
  const { reconcileFinalCompletion } = require('../review-final');
  const { planningBlob, readLocalPlanning } = require('../review-local-planning');
  const f = splitFixture(t);
  const { spec } = f;
  const file = (name) => path.join(spec.journal, name);
  const node = fs.realpathSync(process.execPath);
  const npm = path.join(f.parent, 'pinned-empty-tool-fixture');
  fs.mkdirSync(npm, { mode: 0o700 });
  const continuation = path.join(f.parent, 'review-continuation');
  fs.mkdirSync(continuation, { mode: 0o700 });
  const enrollment = { version: 1, spec, continuation, tools: { node, pnpm: node, npm },
    cache: { store: npm, metadata: npm }, codexHome: npm, claudeHome: npm, codex: node, claude: node };
  engineeringTraceability(f);
  spec.projectVerification.toolchain = toolsIdentity(enrollment.tools);
  spec.phaseAuditTransport = 'native-gsd';
  spec.changed = ['lib/evidence-row.mjs'];
  approve(f);
  await assert.rejects(dispatchFinal(spec, async (wave) => {
    f.write(spec.changed[0], 'export const testFixture = true;\n');
    f.write(summary, '---\nstatus: complete\n---\n\n- `node --check lib/evidence-row.mjs`: passed.\n');
    git(spec.source, 'add', spec.changed[0]);
    git(spec.source, 'commit', '-qm', 'feat(01-01): syntax control');
    const candidate = git(spec.source, 'rev-parse', 'HEAD');
    const planning = captureLocalPlanning(spec);
    const coordinates = { candidate, tree: planning.snapshot.tree, planning: planning.id };
    for (const kind of ['local', 'audit']) await settleProjectCheck(spec, coordinates, kind, (claim) => projectObservation(kind, claim));
    assert.ok(projectChecks(spec, coordinates).audit.receipt);
    for (const step of Object.keys(auditRoles)) await auditFinalStep(spec, step, (request) =>
      ({ ...auditTransport(f)(request), kind: 'native-gsd' }));
    const invocation = digest('original bounded implementation fixture');
    const stream = Buffer.from(JSON.stringify({type:'thread.started',thread_id:executor})+'\n'+
      JSON.stringify({type:'turn.completed'})+'\n');
    writeOnce(file('implementation-live-process.json'), { launches: 1, invocation, wave, role: {
      runtime: 'codex', model: 'gpt-6.1-terra', effort: 'medium', deadlineMs: 150000, subscription: 'ChatGPT', invocation } });
    writeOnce(file('implementation-live-exit.json'), { launches: 1, exitCode: 0, signal: null,
      timedOut: false, elapsedMs: 1, lifecycle: { reaped: true, error: null } });
    writeOnce(file('implementation-live-result.json'), { session: executor, transcript: digest(stream) });
    fs.writeFileSync(file('implementation-live.ndjson'), stream);
    writeOnce(file('phase-completion-dispatch.json'), { id: 'retained-native-completion-fixture',
      candidate, phase: spec.phase, policy: hash(spec), planning: captureLocalPlanning(spec).id });
    const result = native(spec.source, 'phase.complete', '1');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).warnings,
      ['01-01-SUMMARY.md: references 1 file(s) not on disk: node --check lib/evidence-row.mjs']);
    throw new Error('historical controller refused the native warning');
  }), /historical controller refused/);
  const refuse = (change, reason) => {
    change();
    assert.throws(() => reconcileFinalCompletion(enrollment), reason);
    assert.equal(readReceipt(file('phase-completion-result.json')), null);
  };
  const saved = (file) => fs.readFileSync(path.join(spec.source, file));
  const summaryBytes = saved(summary);
  refuse(() => f.write(summary, summaryBytes.toString().replace('passed.', 'failed.')), /Verifier did not pass/);
  f.write(summary, summaryBytes);
  const sourceBytes = saved(spec.changed[0]);
  refuse(() => f.write(spec.changed[0], 'export const substituted = true;\n'), /checkout is not clean/);
  f.write(spec.changed[0], sourceBytes);
  const roadmap = saved('.planning/ROADMAP.md');
  refuse(() => f.write('.planning/ROADMAP.md', roadmap.toString()+'\nUnexpected edit.\n'), /differs from the native reconstruction/);
  f.write('.planning/ROADMAP.md', roadmap);
  const reconstructionBytes = fs.readFileSync(file('phase-completion-reconstruction.json'));
  const originalReconstruction = readReceipt(file('phase-completion-reconstruction.json'));
  const rewriteFixture = (name, record) => fs.writeFileSync(file(name), JSON.stringify({ record, checksum: hash(record) }));
  for (const warning of ['genuinely missing file', 'additional warning']) {
    const output = JSON.parse(Buffer.from(originalReconstruction.process.stdout.base64, 'base64'));
    if (warning === 'genuinely missing file') output.warnings = ['01-01-SUMMARY.md: references 1 file(s) not on disk: lib/missing.mjs'];
    else output.warnings.push(warning);
    const base64 = Buffer.from(JSON.stringify(output)).toString('base64');
    refuse(() => rewriteFixture('phase-completion-reconstruction.json', {
      ...originalReconstruction, process: { ...originalReconstruction.process,
        stdout: { ...originalReconstruction.process.stdout, base64, size: Buffer.from(base64, 'base64').length } },
    }), /Unexpected native completion warning/);
  }
  refuse(() => rewriteFixture('phase-completion-reconstruction.json', {
    ...originalReconstruction, process: { ...originalReconstruction.process, exitCode: 1 },
  }), /did not finish successfully/);
  fs.writeFileSync(file('phase-completion-reconstruction.json'), reconstructionBytes);
  const receiptBytes = fs.readFileSync(file('project-registry-audit-result.json'));
  refuse(() => rewriteFixture('project-registry-audit-result.json', {claim: 'bad', observation: 'bad'}),
    /Missing or stale audit/);
  fs.writeFileSync(file('project-registry-audit-result.json'), receiptBytes);
  const now = Date.now;
  try {
    refuse(() => { Date.now = () => now() + 86_400_000 + 1; }, /stale/);
  } finally { Date.now = now; }

  const enrolled = { enrollment: hash(enrollment), checkpoint: readReceipt(file('checkpoint.json')).checkpoint,
    criteria: digest(saved('.planning/CRITERIA.md')) };
  writeOnce(file('project-enrollment.json'), enrolled);
  writeOnce(path.join(spec.source, '.git', 'relay-project-review.json'), enrolled);
  const enrollmentFile = file('enrollment.json');
  fs.writeFileSync(enrollmentFile, JSON.stringify(enrollment), { mode: 0o600 });
  const errors = [], outputs = [];
  const cli = { cwd: spec.source, stdout: { write: (value) => outputs.push(value) },
    stderr: { write: (value) => errors.push(value) }, reviewConfirm: async (_context, _checkpoint, _owner, _roles, approval) => {
      assert.equal(approval.check, 'node --check lib/evidence-row.mjs');
      return true;
    }, reviewTransport: { reviewInvocation: () => digest('fixture reviewer wrapper'), review: assert.fail } };
  assert.equal(await main(['review', 'reconcile-completion', enrollmentFile], cli), 0, errors.join(''));
  const settled = JSON.parse(outputs.at(-1));
  delete settled.proposedReview;
  assert.equal(settled.dispatch, 'none');
  assert.equal(finalPacket(spec).tip, settled.execution.tip);
  const auditObservationFile = file('project-registry-audit-observation.json');
  const auditObservationBytes = fs.readFileSync(auditObservationFile);
  const auditObservation = readReceipt(auditObservationFile);
  const replacement = { ...auditObservation, stdout: auditObservation.stdout + '\n' };
  rewriteFixture('project-registry-audit-observation.json', replacement);
  rewriteFixture('project-registry-audit-result.json', { ...readReceipt(file('project-registry-audit-result.json')),
    observation: hash(replacement) });
  assert.throws(() => finalPacket(spec), /Reconciled native completion evidence changed/);
  fs.writeFileSync(auditObservationFile, auditObservationBytes);
  fs.writeFileSync(file('project-registry-audit-result.json'), receiptBytes);
  assert.equal(readReceipt(file('final-review-dispatch.json')), null);
  assert.equal(await main(['review', 'resume', enrollmentFile], cli), 3);
  assert.match(errors.at(-1), /No completed review capture/);
  cli.reviewConfirm = async (_context, _checkpoint, _owner, _roles, approval) => {
    assert.equal(approval.action, 'review-reconciled-candidate');
    assert.equal(approval.review.submission.length, 64);
    return false;
  };
  assert.equal(await main(['review', 'run', enrollmentFile], cli), 3);
  assert.match(errors.at(-1), /Exact reconciled candidate review was not approved/);
  assert.equal(readReceipt(file('final-review-dispatch.json')), null);
  assert.equal(git(spec.target, 'rev-parse', acceptedRef), spec.base);
  assert.deepEqual(reconcileFinalCompletion(enrollment), settled);
  // Simulate interruption after completion settlement but before the
  // implementation-to-review envelope was made durable.
  fs.unlinkSync(file('execution.json'));
  assert.deepEqual(reconcileFinalCompletion(enrollment), settled);
  assert.equal(fs.readFileSync(file('phase-completion-reconstruction.json')).compare(reconstructionBytes), 0);
  const claim = readReceipt(file('phase-completion-dispatch.json'));
  assert(planningBlob(readLocalPlanning(spec, claim.planning, claim.candidate), summary).equals(summaryBytes));
});
