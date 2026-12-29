'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline/promises');
const { isDeepStrictEqual } = require('node:util');
const { git, gitText, localRepository, privateDir, readAcceptedRef, readReceipt, writeOnce } = require('./review-integration.js');
const { inspectCheckpoint, recordCheckpoint, dispatchFinal, auditFinalStep, completeFinalAudits, finalPacket,
  reconcileFinalCompletion, reserveFinalReview, promoteFinal, resumeFinal } = require('./review-final.js');
const { captureLocalPlanning, planningBlob, readLocalPlanning } = require('./review-local-planning.js');
const { verificationPolicy, verificationInputs, projectChecks, settleProjectCheck } = require('./review-verification.js');
const { hash, digest, requireProof } = require('./review-wave.js');
const { completionSyntaxCommand } = require('./review-operator.js');
const { claimRunOwnership, releaseRunOwnership } = require('./runtime-state.js');
const { bindClaudeStructuredLaunch, profile } = require('./adapters/claude-review.js');

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
}

function enrollmentFile(file, cwd) {
  requireProof(typeof file === 'string' && path.isAbsolute(file) && fs.realpathSync(file) === file,
    'Supply a canonical absolute path to the private enrollment file');
  const stat = fs.lstatSync(file);
  requireProof(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
    (stat.mode & 0o777) === 0o600 && stat.size <= 16384, 'Enrollment requires an operator-owned mode 0600 file');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  requireProof(exact(value, ['version', 'spec', 'continuation', 'tools', 'cache', 'claudeHome', 'codexHome', 'codex', 'claude']) &&
    value.version === 1, 'Unsupported review enrollment');
  const { spec, tools, cache } = value;
  requireProof(exact(spec, ['source', 'target', 'journal', 'base', 'phase', 'dependentPhase', 'owner', 'operation',
    'changed', 'evidenceFiles', 'summary', 'verification', 'completionPaths', 'planningMode', 'phaseAudit', 'phaseAuditTransport',
    'reviewMode', 'projectVerification']) && spec.phaseAuditTransport === 'native-gsd' &&
    path.dirname(file) === spec.journal && privateDir(spec.journal) === spec.journal &&
    localRepository(cwd) === spec.source, 'Run the review command from its standalone enrolled source');
  requireProof(exact(tools, ['node', 'npm', 'pnpm']) && exact(cache, ['store', 'metadata']) &&
    ['source', 'target', 'journal'].every((key) => path.isAbsolute(spec[key])) &&
    [value.continuation, value.claudeHome, value.codexHome, value.codex, value.claude,
      ...Object.values(tools), cache.store, cache.metadata].every((entry) =>
      typeof entry === 'string' && path.isAbsolute(entry) && fs.realpathSync(entry) === entry),
  'Invalid pinned operator paths');
  const isolated = [spec.source, spec.target, spec.journal, value.continuation];
  requireProof(privateDir(value.continuation) === value.continuation &&
    isolated.every((p, i) => isolated.every((q, j) => i === j || (p !== q && !q.startsWith(p + path.sep)))),
  'Review directories must be separate');
  requireProof(Array.isArray(spec.changed) && spec.changed.length > 0 &&
    Array.isArray(spec.evidenceFiles) && spec.evidenceFiles.length > 0 && spec.evidenceFiles.length <= 64 &&
    [...spec.changed, ...spec.evidenceFiles].every((file) =>
    typeof file === 'string' && file.split('/').every(piece => /^[a-zA-Z0-9_. -]+$/.test(piece) &&
      piece !== '.' && piece !== '..') && !/^(?:\.git|\.gsd|\.planning|\.codex|\.claude)(?:\/|$)/i.test(file)),
  'Invalid approved source scope');
  verificationPolicy(spec);
  return value;
}

function reviewerPacket(spec, packet, checkpoint) {
  const paths = [...spec.evidenceFiles, 'package.json', 'pnpm-workspace.yaml', spec.projectVerification.localEntry];
  const inputs = Object.fromEntries([...new Set(paths)].map(file => {
    const base = git(spec.source, 'show', packet.base + ':' + file).toString('utf8');
    const candidate = git(spec.source, 'show', packet.tip + ':' + file).toString('utf8');
    return [file, base === candidate ? { both: base } : { base, candidate }];
  }));
  const reconciliation = packet.planning?.completion?.reconciliation
    ? readReceipt(path.join(spec.journal, 'phase-completion-reconciliation.json')) : null;
  const reconstruction = reconciliation
    ? readReceipt(path.join(spec.journal, 'phase-completion-reconstruction.json')) : null;
  return Buffer.from(JSON.stringify({ packet, checkpoint, verificationInputs: inputs,
    ...(reconstruction ? { completionReconciliation: { ...reconciliation, origin: reconstruction.origin,
      nativeResult: JSON.parse(Buffer.from(reconstruction.process.stdout.base64, 'base64')) } } : {}),
    notes: 'Local verification and the public registry audit ran as separate required operations. Exact source, planning, lock and check identities are controlled by Relay. Do not infer a monolithic verify:foundation run. Phase 2 or any dependent phase must remain undispatched.',
    priorFindings: [] }));
}

async function confirmCheckpoint({ stdin, stdout }, checkpoint, owner, roles, approval) {
  requireProof(stdin.isTTY && stdout.isTTY, 'Review dispatch requires the foreground operator terminal');
  stdout.write(JSON.stringify({ owner, checkpoint, approval, roles }, null, 2) + '\n');
  const terminal = createInterface({ input: stdin, output: stdout });
  try { return (await terminal.question('Approve the enrollment and checkpoint by entering the approval digest: ')) === approval.digest; }
  finally { terminal.close(); }
}

function prepareFinalReview(enrollment, transport, checkpoint) {
  const packet = finalPacket(enrollment.spec);
  const input = reviewerPacket(enrollment.spec, packet, checkpoint);
  requireProof(input.length <= 68000, 'Complete reviewer packet exceeds supported transport bound');
  const launch = bindClaudeStructuredLaunch({ ...profile, wrapperInvocation: transport.reviewInvocation(enrollment),
    submission: digest(input) });
  return { packet, input, launch };
}

async function runReviewCommand(action, file, context) {
  const { cwd, stdout, stderr, transport = require('./review-runtime.js'),
    confirm = confirmCheckpoint, load = enrollmentFile } = context;
  if (!['preflight', 'run', 'resume', 'reconcile-completion'].includes(action)) {
    stderr.write('Usage: gsd-relay review <preflight|run|resume|reconcile-completion> <private-enrollment.json>\n');
    return 2;
  }
  let ownership, journal;
  try {
    const enrollment = load(file, cwd);
    const { spec, continuation } = enrollment;
    journal = spec.journal;
    if (action === 'preflight') {
      const checkpoint = inspectCheckpoint(spec);
      verificationInputs(spec, { candidate: spec.base, tree: gitText(spec.source, 'rev-parse', 'HEAD^{tree}'),
        planning: checkpoint.planning }, spec.source);
      for (const name of spec.evidenceFiles) git(spec.source, 'show', spec.base + ':' + name);
      const roles = await transport.preflight(enrollment, checkpoint);
      stdout.write(JSON.stringify({ checkpoint, roles, dispatch: 'none' }, null, 2) + '\n');
      return 0;
    }
    ownership = claimRunOwnership(journal);
    requireProof(ownership.claimed, 'Another review controller owns this journal');
    const stored = readReceipt(path.join(journal, 'project-enrollment.json'));
    if (action === 'resume') {
      const marker = readReceipt(path.join(spec.source, '.git', 'relay-project-review.json'));
      requireProof(stored && stored.enrollment === hash(enrollment) && hash(stored) === hash(marker), 'Missing or changed review enrollment');
      const accepted = readReceipt(path.join(journal, 'final-complete.json'));
      const intent = readReceipt(path.join(journal, 'final-intent.json'));
      if (!accepted && (!intent || readAcceptedRef(spec.target) === spec.base)) {
        const outcome = readReceipt(path.join(journal, 'review-live-observation.json'));
        const execution = readReceipt(path.join(journal, 'execution.json'));
        requireProof(outcome && execution, 'No completed review capture can be reconciled; no stage was dispatched');
        const stream = fs.readFileSync(path.join(journal, 'review-live.ndjson'));
        promoteFinal(spec, finalPacket(spec), stream, [execution.session], { execution: outcome });
      }
      const completion = resumeFinal(spec, continuation);
      stdout.write(JSON.stringify(completion, null, 2) + '\n');
      return 0;
    }
    async function runFinalReview(execution, prepared, role) {
      const { packet, input, launch } = prepared;
      if (transport.preflightReview) await transport.preflightReview(enrollment, input);
      const claim = reserveFinalReview(spec, packet, { invocation: hash(launch), structured: launch,
        deadlineMs: profile.deadlineMs, owner: spec.owner });
      stdout.write(JSON.stringify({ stage: 'review', ...role }) + '\n');
      const { stream, observation } = await transport.review(enrollment, input, claim, role);
      promoteFinal(spec, packet, stream, [execution.session], { execution: observation });
      const completion = resumeFinal(spec, continuation);
      stdout.write(JSON.stringify(completion, null, 2) + '\n');
      return 0;
    }

    const read = (name) => readReceipt(path.join(journal, name + '.json'));
    if (action === 'reconcile-completion' || (action === 'run' && stored && read('phase-completion-reconciliation'))) {
      const marker = readReceipt(path.join(spec.source, '.git', 'relay-project-review.json'));
      const checkpoint = read('phase-approval');
      requireProof(stored && marker && checkpoint && stored.enrollment === hash(enrollment) && hash(stored) === hash(marker) &&
        stored.checkpoint === checkpoint.checkpoint && fs.readdirSync(continuation).length === 0,
      'Missing or changed review enrollment');
      const original = readLocalPlanning(spec, checkpoint.planning, spec.base);
      requireProof(stored.criteria === digest(planningBlob(original, '.planning/CRITERIA.md')) &&
        !read('final-review-dispatch') && !read('final-intent'), 'Changed approval or review already reserved');
      const claim = read('phase-completion-dispatch');
      requireProof(claim && claim.policy === hash(spec), 'Missing original completion dispatch');
      if (action === 'reconcile-completion') {
        const approval = { action, enrollment: hash(enrollment), claim: hash(claim), candidate: claim.candidate,
          tree: gitText(spec.source, 'rev-parse', 'HEAD^{tree}'), planning: claim.planning, check: completionSyntaxCommand };
        requireProof(await confirm(context, checkpoint, spec.owner, {}, { ...approval, digest: hash(approval) }),
          'Exact completion reconciliation was not approved');
        const recovered = reconcileFinalCompletion(enrollment);
        const { launch } = prepareFinalReview(enrollment, transport, checkpoint);
        stdout.write(JSON.stringify({ ...recovered, proposedReview: launch }, null, 2) + '\n');
        return 0;
      }
      const completion = read('phase-completion-result');
      const execution = read('execution');
      requireProof(completion?.reconciliation === hash(read('phase-completion-reconciliation')) && execution &&
        execution.checkpoint === checkpoint.checkpoint && execution.tip === completion.candidate &&
        execution.planning === completion.outputPlanning, 'Deterministic completion reconciliation has not settled');
      const prepared = prepareFinalReview(enrollment, transport, checkpoint);
      const approval = { action: 'review-reconciled-candidate', enrollment: hash(enrollment),
        completion: hash(completion), review: prepared.launch };
      const role = { runtime: 'claude', model: profile.model, effort: profile.effort,
        deadlineMs: profile.deadlineMs, subscription: 'Claude Max' };
      requireProof(await confirm(context, checkpoint, spec.owner, { review: role }, { ...approval, digest: hash(approval) }),
        'Exact reconciled candidate review was not approved');
      requireProof(hash(prepareFinalReview(enrollment, transport, checkpoint).launch) === hash(prepared.launch),
        'Reconciled review evidence changed after operator confirmation');
      return await runFinalReview(execution, prepared, role);
    }
    requireProof(!stored && !readReceipt(path.join(journal, 'checkpoint.json')) &&
      fs.readdirSync(continuation).length === 0, 'Review already attempted or continuation is not empty; reconcile without redispatch');
    const checkpoint = inspectCheckpoint(spec);
    verificationInputs(spec, { candidate: spec.base, tree: gitText(spec.source, 'rev-parse', 'HEAD^{tree}'),
      planning: checkpoint.planning }, spec.source);
    for (const name of spec.evidenceFiles) git(spec.source, 'show', spec.base + ':' + name);
    const roles = await transport.preflight(enrollment, checkpoint);
    const start = captureLocalPlanning(spec);
    requireProof(start.id === checkpoint.planning, 'Approved planning changed during preflight');
    const approved = { enrollment: hash(enrollment), checkpoint: checkpoint.checkpoint,
      criteria: digest(planningBlob(start.snapshot, '.planning/CRITERIA.md')) };
    requireProof(await confirm(context, checkpoint, spec.owner, roles, { ...approved, digest: hash(approved) }),
      'Exact checkpoint and criteria were not approved');
    const owner = approved;
    // This marker follows the standalone source checkout, even if a second
    // process points at a different journal.
    const sourceMarker = path.join(spec.source, '.git', 'relay-project-review.json');
    requireProof(!readReceipt(sourceMarker), 'Source already has an enrolled review');
    writeOnce(sourceMarker, owner);
    writeOnce(path.join(journal, 'project-enrollment.json'), owner);
    recordCheckpoint(spec, { checkpoint: checkpoint.checkpoint, owner: spec.owner, decision: 'approve' });
    function announce(stage) {
      stdout.write(JSON.stringify({ stage, ...roles[stage] }) + '\n');
    }
    const execution = await dispatchFinal(spec, async (wave) => {
      announce('implementation');
      const result = await transport.implement(enrollment, wave, roles);
      requireProof(result?.kind === 'native-codex' && result.exitCode === 0 && result.reaped === true &&
        result.timedOut === false && result.limited === false, 'Codex implementation did not finish');
      const candidate = gitText(spec.source, 'rev-parse', 'HEAD');
      const coordinates = { candidate, tree: gitText(spec.source, 'rev-parse', candidate + '^{tree}'),
        planning: captureLocalPlanning(spec).id };
      for (const kind of ['local', 'audit']) {
        await settleProjectCheck(spec, coordinates, kind, claim => transport.verify(enrollment, kind, claim));
      }
      requireProof(captureLocalPlanning(spec).id === coordinates.planning &&
        gitText(spec.source, 'rev-parse', 'HEAD') === coordinates.candidate, 'Candidate changed during project verification');
      const evidence = projectChecks(spec, coordinates);
      for (const step of ['nyquist', 'security', 'verifier']) {
        announce(step);
        await auditFinalStep(spec, step, request => transport.audit(enrollment, request, roles, evidence));
      }
      completeFinalAudits(spec);
      return result;
    });
    return await runFinalReview(execution, prepareFinalReview(enrollment, transport, checkpoint), roles.review);
  } catch (error) {
    stderr.write('Review blocked: ' + error.message + '\n');
    return 3;
  } finally {
    if (ownership?.claimed) releaseRunOwnership(journal, { token: ownership.token });
  }
}

module.exports = { runReviewCommand };
