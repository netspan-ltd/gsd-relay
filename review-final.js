'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { acceptedRef, git, gitText, localRepository, privateDir, readAcceptedRef, readReceipt, writeOnce, restorePlanning, validateRetainedHistory, encloses } = require('./review-integration.js');
const { diskProof, sourceDiskProof, phaseAuditPolicy, verifyRestoredAudits, runAuditedStep, requirePhaseAudits, completeAuditedPhase, reconcileAuditedCompletion, verifyCompletionReconciliation, recoverNyquist, invalidateSecurityAudit, inspectSecuritySuccessor, recordSecuritySuccessor, runSecuritySuccessor } = require('./review-phase-audit.js');
const { profile: structuredReview, qualifiedClaudeLaunch, claudeStructuredReceipt } = require('./adapters/claude-review.js');
const { defaultReviewDeadlineMs, nativeReviewReceipt } = require('./native-milestone.js');
const { readGsdState, readPhasePlanIndex, readGsdFrontmatter, resolveVerificationReport, readEvaluationScope } = require('./gsd.js');
const { hash, digest, requireProof } = require('./review-wave.js');
const { localPlanning, captureLocalPlanning, storeLocalPlanning, readLocalPlanning, planningBlob,
  localApproval, verifyLocalRequirementsCompletion, requirePrivateSourceHistory } = require('./review-local-planning.js');

const { verificationPolicy, projectChecks } = require('./review-verification.js');

const branch = 'refs/heads/relay-review-prototype';

function validateDirectories({ source, target, journal }) {
  const roots = [localRepository(source), localRepository(target), privateDir(journal)].sort();
  requireProof(roots.every((root, index) => !roots.slice(0, index).some((parent) =>
    root === parent || root.startsWith(parent + path.sep))), 'Separate qualification directories are required');
  requireProof(gitText(source, 'symbolic-ref', 'HEAD') === branch &&
    gitText(target, 'symbolic-ref', 'HEAD') === branch, 'Reserved qualification branches are required');
}

function inspectCheckpoint(spec) {
  validateDirectories(spec);
  if (spec.projectVerification !== undefined) verificationPolicy(spec);
  requireProof(spec.reviewMode === undefined || spec.reviewMode === structuredReview.mode,
    'Unsupported final review mode');
  requireProof(spec.reviewPriorFindings === undefined || (spec.reviewMode === structuredReview.mode &&
    Array.isArray(spec.reviewPriorFindings) && spec.reviewPriorFindings.length <= 16 &&
    spec.reviewPriorFindings.every((finding) => typeof finding === 'string' && finding.trim().length > 0 &&
      finding.length <= 512)), 'Invalid structured review prior findings');
  const { source, target, base, phase, operation } = spec;
  const local = localPlanning(spec);
  requireProof(spec.planningMode === undefined || (local && spec.phaseAudit === true), 'Unsupported final planning mode');
  requireProof(/^[0-9a-f]{40}$/.test(base) && /^\d+$/.test(phase) && typeof operation === 'string' &&
    /^[a-zA-Z0-9 ._-]{1,120}$/.test(operation), 'Invalid bounded operation');
  requireProof(readAcceptedRef(target) === base && sourceDiskProof(source, local, 'HEAD') === base &&
    (local || diskProof(target, 'HEAD') === base), 'Checkpoint base changed');
  phaseAuditPolicy(spec);
  const index = readPhasePlanIndex(source, phase);
  const state = readGsdState(source);
  const current = state.phases.find(({ id }) => id === phase);
  requireProof(state.nextPhase === phase && current && !current.roadmapComplete &&
    [null, 'missing'].includes(current.verificationStatus) &&
    !index.warning && !index.warnings?.length && index.has_checkpoints === false &&
    index.plans.length > 0 && index.ready_plans.length === 1 &&
    index.plans.filter(({ has_summary: done }) => !done).length === 1, 'Final wave is ambiguous or has a native checkpoint');
  const plan = index.plans.find(({ id }) => id === index.ready_plans[0]);
  requireProof(plan.ready && plan.autonomous && !plan.halted && !plan.gap_closure &&
    index.plans.every(({ wave }) => wave <= plan.wave), 'Last plan is not ready');
  const planning = local ? captureLocalPlanning(spec) : null;
  const config = JSON.parse(local ? planningBlob(planning.snapshot, '.planning/config.json') :
    git(source, 'show', base + ':.planning/config.json'));
  if (local) {
    requirePrivateSourceHistory(source, base);
    planningBlob(planning.snapshot, '.planning/REQUIREMENTS.md');
    planningBlob(planning.snapshot, '.planning/CRITERIA.md');
  }
  requireProof(config.commit_docs === !local && config.workflow?.auto_advance === false &&
    config.workflow?._auto_chain_active !== true && !process.env.GSD_WORKSTREAM, 'Ambiguous final-wave configuration');
  const coordinate = { policy: hash(spec), base, phase, plan: plan.id, wave: plan.wave, operation };
  if (local) coordinate.planning = planning.id;
  return { ...coordinate, checkpoint: hash(coordinate) };
}

function recordCheckpoint(spec, grant) {
  const checkpoint = inspectCheckpoint(spec);
  requireProof(grant?.checkpoint === checkpoint.checkpoint &&
    grant.owner === spec.owner && typeof spec.owner === 'string' && spec.owner.length > 0 &&
    ['approve', 'deny'].includes(grant.decision) && Object.keys(grant).length === 3, 'Exact owner decision required');
  writeOnce(path.join(spec.journal, 'checkpoint.json'), grant);
}

async function dispatchFinal(spec, run) {
  const checkpoint = inspectCheckpoint(spec);
  const approval = readReceipt(path.join(spec.journal, 'checkpoint.json'));
  requireProof(approval?.decision === 'approve' && approval.owner === spec.owner &&
    approval.checkpoint === checkpoint.checkpoint, 'Human checkpoint pending or denied');
  const local = localPlanning(spec);
  if (local) {
    const planning = captureLocalPlanning(spec);
    requireProof(planning.id === checkpoint.planning, 'Owner-approved planning snapshot changed');
    storeLocalPlanning(spec, planning);
  }
  const reservation = path.join(spec.journal, 'dispatch');
  const fd = fs.openSync(reservation, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(checkpoint)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const journal = fs.openSync(spec.journal, 'r');
  try { fs.fsyncSync(journal); } finally { fs.closeSync(journal); }
  if (spec.phaseAudit === true) writeOnce(path.join(spec.journal, 'phase-approval.json'), checkpoint);
  const result = await run({ phase: checkpoint.phase, wave: checkpoint.wave, args: [checkpoint.phase, '--wave', String(checkpoint.wave)] });
  return settleFinalExecution(spec, checkpoint, result);
}

function settleFinalExecution(spec, checkpoint, result) {
  const { source, journal } = spec;
  const local = localPlanning(spec);
  requireProof(['offline-synthetic', 'native-codex'].includes(result?.kind) && result.exitCode === 0 && result.reaped === true &&
    result.timedOut === false && result.limited === false &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.session), 'Final execution did not settle');
  const execution = { checkpoint: checkpoint.checkpoint, policy: checkpoint.policy, plan: checkpoint.plan, kind: result.kind,
    tip: sourceDiskProof(spec.source, local, 'HEAD'), session: result.session };
  if (local) {
    const completion = readReceipt(path.join(spec.journal, 'phase-completion-result.json'));
    execution.planning = captureLocalPlanning(spec).id;
    requireProof(completion?.outputPlanning === execution.planning && completion.candidate === execution.tip,
      'Local final execution lacks exact native completion evidence');
  }
  writeOnce(path.join(spec.journal, 'execution.json'), execution);
  return execution;
}

function finalPacket(spec) {
  validateDirectories(spec);
  const { source, target, base, phase, verification, summary, changed, completionPaths } = spec;
  const local = localPlanning(spec);
  const tip = sourceDiskProof(source, local, 'HEAD');
  const tree = gitText(source, 'rev-parse', 'HEAD^{tree}');
  requireProof(tip !== base && gitText(source, 'rev-list', '--parents', base + '..' + tip) === tip + ' ' + base &&
    [base, tip].includes(readAcceptedRef(target)) && (local || diskProof(target, 'HEAD') === base),
  'Final history or accepted base changed');
  const files = git(source, 'diff', '--name-only', '--no-renames', '-z', base, tip).toString('utf8').split('\0');
  requireProof(files.pop() === '', 'Invalid candidate paths');
  files.sort();
  requireProof(hash(files) === hash([...changed].sort()) &&
    (local || (completionPaths.every((name) => files.includes(name)) && files.includes(verification) && files.includes(summary))),
  'Unexpected final completion scope');
  if (local) requirePrivateSourceHistory(source, tip);
  const reportPath = path.join(source, verification);
  requireProof(resolveVerificationReport(source, path.dirname(reportPath)) === reportPath, 'Ambiguous native verification artifact');
  const report = readGsdFrontmatter(source, reportPath);
  const sourceChanges = files.filter((file) => !file.startsWith('.planning/'));
  requireProof(/^v4:sha256:[0-9a-f]{64}$/.test(report.covered_digest) &&
    sourceChanges.length > 0 && Array.isArray(report.covered_files) &&
    sourceChanges.every((file) => report.covered_files.includes(file)), 'Missing native verification coverage');
  // diskProof already compared the checked-out bytes of these blobs with HEAD.
  const tracked = new Set(new TextDecoder('utf-8', { fatal: true }).decode(
    git(source, 'ls-tree', '-r', '--name-only', '-z', tip)).split('\0').filter(Boolean));
  // The local path validates each input against its corresponding pinned snapshot in requirePhaseAudits.
  requireProof(local || report.covered_files.every((file) => tracked.has(file)), 'Native verification inputs are outside the exact Git tree');
  const execution = readReceipt(path.join(spec.journal, 'execution.json'));
  requireProof(execution?.tip === tip && (!local || execution.planning === captureLocalPlanning(spec).id),
    'Native execution record does not identify candidate');
  const audits = requirePhaseAudits(spec, tip, execution);
  const scope = readEvaluationScope(source, execution.plan);
  requireProof(scope.status === 'resolved' && scope.unit?.planId === execution.plan &&
    scope.commits?.length === 1 && scope.commits[0].sha === tip, 'GSD could not resolve the final commit scope');
  const view = readGsdState(source);
  const completed = view.phases.find(({ id }) => id === phase);
  requireProof(completed?.roadmapComplete && completed.verificationStatus === 'passed' &&
    completed.plans.length > 0 && completed.plans.every(({ hasSummary }) => hasSummary) &&
    view.nextPhase === spec.dependentPhase, 'Native completion evidence is invalid');
  const diff = new TextDecoder('utf-8', { fatal: true }).decode(git(source, 'diff', '--binary', '--no-color',
    '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', base, tip));
  const initial = local ? localApproval(spec) : null;
  const requirements = (local ? planningBlob(initial, '.planning/REQUIREMENTS.md') :
    git(source, 'show', base + ':.planning/REQUIREMENTS.md')).toString('utf8');
  const criteria = (local ? planningBlob(initial, '.planning/CRITERIA.md') :
    git(source, 'show', base + ':CRITERIA.md')).toString('utf8');
  let tests;
  if (spec.projectVerification !== undefined) {
    // Once the ref has advanced, replay validates at the recorded acceptance
    // decision. A pending source promotion always requires a fresh audit.
    const intent = readReceipt(path.join(spec.journal, 'final-intent.json'));
    const clock = readAcceptedRef(target) === tip && intent?.tip === tip ? intent.verifiedAt : Date.now();
    requireProof(Number.isSafeInteger(clock) && clock <= Date.now(), 'Missing project verification time');
    tests = projectChecks(spec, { candidate: tip, tree, planning: audits[0].inputPlanning }, { clock });
  } else {
    // Historical fixture packets must retain their original bytes and checks.
    requireProof(!files.includes('check.cjs'), 'Required check was changed');
    const command = ['node', 'check.cjs'];
    const check = spawnSync(process.execPath, command.slice(1), { cwd: source, env: {}, encoding: 'utf8',
      timeout: 10000, maxBuffer: 65536 });
    requireProof(check.status === 0 && check.stdout === 'final qualification passed\n', 'Required checks did not pass');
    tests = { command, exitCode: check.status, output: check.stdout };
  }
  requireProof(sourceDiskProof(source, local, 'HEAD') === tip &&
    (!local || captureLocalPlanning(spec).id === execution.planning), 'Candidate changed while checking');
  const packet = { base, tip, tree, diff, requirements, criteria, tests, executionKind: execution.kind, unit: spec.operation };
  if (audits.length) packet.phaseAudits = audits;
  if (local) {
    const snapshot = readLocalPlanning(spec, execution.planning, tip);
    const phaseDir = path.dirname(verification).slice('.planning/'.length) + '/';
    const relevant = new Set(['config.json', 'CRITERIA.md', ...completionPaths.map((file) => file.slice('.planning/'.length))]);
    const completion = readReceipt(path.join(spec.journal, 'phase-completion-result.json'));
    verifyCompletionReconciliation(spec, completion, readReceipt(path.join(spec.journal, 'phase-completion-dispatch.json')),
      audits, tests);
    packet.planning = { id: execution.planning, source: snapshot.source, tree: snapshot.tree, workflow: snapshot.workflow,
      manifest: snapshot.files.map(({ name, sha }) => ({ name, sha })),
      evidence: snapshot.files.filter(({ name }) => name.startsWith(phaseDir) || relevant.has(name)), completion };
  }
  return { ...packet, bound: { snapshot: hash(packet), tests: hash(tests), requirements: digest(requirements), criteria: digest(criteria) } };
}

function reserveFinalReview(spec, packet, { invocation, deadlineMs = defaultReviewDeadlineMs, owner, priorReviewers = [], structured }) {
  requireProof(hash(finalPacket(spec)) === hash(packet) && readAcceptedRef(spec.target) === spec.base,
    'Review dispatch requires the current quarantined candidate');
  requireProof(typeof invocation === 'string' && /^[a-f0-9]{64}$/.test(invocation) &&
    Array.isArray(priorReviewers) && priorReviewers.length < 3 &&
    priorReviewers.every((id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)),
  'Invalid final review invocation or prior session evidence');
  requireProof(Number.isSafeInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 240000 &&
    (deadlineMs === defaultReviewDeadlineMs || (typeof owner === 'string' && owner === spec.owner)), 'Final review deadline override requires owner authorisation');
  if (spec.reviewMode === structuredReview.mode) {
    requireProof(invocation === hash(qualifiedClaudeLaunch(structured)) && deadlineMs === structuredReview.deadlineMs,
      'Missing or mismatched authorised structured review launch');
  } else requireProof(spec.reviewMode === undefined && structured === undefined, 'Unsupported final review mode');
  const claimPath = path.join(spec.journal, 'final-review-dispatch.json');
  requireProof(!readReceipt(claimPath) && !readReceipt(path.join(spec.journal, 'final-review.json')),
    'Final review already dispatched or settled');
  const claim = { id: randomUUID(), policy: hash(spec), snapshot: packet.bound.snapshot, candidate: packet.tip,
    invocation, deadlineMs, owner: deadlineMs === defaultReviewDeadlineMs ? null : owner, priorReviewers };
  if (structured) claim.structured = structured;
  writeOnce(claimPath, claim);
  return claim;
}

const hexDigest = /^[a-f0-9]{64}$/;
const reviewSession = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const isReviewDigest = (value) => typeof value === 'string' && hexDigest.test(value);

function reviewCoordinates(packet) {
  return { snapshot: packet.bound.snapshot, candidate: packet.tip, tree: packet.tree,
    planning: packet.planning?.id ?? null };
}

function reviewExceptionScope(spec, coordinate, { submission, invocation, deadlineMs, history }) {
  requireProof(spec.reviewMode === undefined, 'Owner exception is unsupported for structured review');
  const { journal } = spec;
  const terminal = readReceipt(path.join(journal, 'final-review.json'));
  const observed = readReceipt(path.join(journal, 'final-review-execution.json'));
  const claim = readReceipt(path.join(journal, 'final-review-dispatch.json'));
  requireProof(terminal?.verdict === 'CHANGES_REQUIRED' && terminal.snapshot === coordinate.snapshot &&
    Array.isArray(terminal.findings) && terminal.findings.length > 0 && terminal.findings.length <= 16 &&
    terminal.findings.every((finding) => typeof finding === 'string' && finding.trim().length > 0) &&
    claim?.priorReviewers?.length === 2 && terminal.claim === hash(claim) &&
    terminal.execution === hash(observed) && terminal.deadlineMs === claim.deadlineMs,
  'A verified terminal final review is required');
  reviewExecutionProof(spec, coordinate.snapshot, coordinate.candidate, observed, claim);
  requireProof(isReviewDigest(submission) && isReviewDigest(invocation) && Number.isSafeInteger(deadlineMs) &&
    deadlineMs > 0 && deadlineMs <= 240000, 'Invalid owner exception invocation or deadline');
  requireProof(Array.isArray(history) && history.length === 2 && history.every((entry, index) =>
    entry && Object.keys(entry).length === 3 && typeof entry.session === 'string' && reviewSession.test(entry.session) &&
    entry.session === claim.priorReviewers[index] && ['TIMED_OUT', 'CHANGES_REQUIRED', 'FAILED'].includes(entry.verdict) &&
    isReviewDigest(entry.evidence)) && typeof terminal.session === 'string' && reviewSession.test(terminal.session) &&
    new Set([...history.map(({ session }) => session), terminal.session].map((session) => session.toLowerCase())).size === 3,
  'Exact exhausted review history is required');
  return { policy: hash(spec), phase: spec.phase, ...coordinate, submission, invocation, deadlineMs, history,
    terminal: hash(terminal), attemptsUsed: 3, additionalAttempts: 1 };
}

function inspectFinalReviewException(spec, packet, request) {
  requireProof(hash(finalPacket(spec)) === hash(packet) && readAcceptedRef(spec.target) === spec.base &&
    !readReceipt(path.join(spec.journal, 'final-intent.json')), 'Owner exception requires the exact quarantined candidate');
  return reviewExceptionScope(spec, reviewCoordinates(packet), request);
}

function recordFinalReviewException(spec, packet, grant, confirmOwner) {
  const scope = inspectFinalReviewException(spec, packet, grant?.scope ?? {});
  requireProof(!readReceipt(path.join(spec.journal, 'final-review-successor-dispatch.json')), 'Owner exception already consumed');
  const authorised = hash(grant);
  requireProof(hash(grant.scope) === hash(scope) && grant.owner === spec.owner &&
    typeof grant.owner === 'string' && grant.owner.length > 0 && ['approve', 'deny'].includes(grant.decision) &&
    isReviewDigest(grant.authorization) && Object.keys(grant).length === 4 &&
    typeof confirmOwner === 'function' && confirmOwner(structuredClone(grant)) === true, 'Verified explicit owner exception decision required');
  // Re-derive after the trusted host checks the owner channel. The verifier is
  // supplied by the operator, outside both provider sessions and proposal data.
  requireProof(hash(grant) === authorised && hash(inspectFinalReviewException(spec, packet, scope)) === hash(grant.scope),
  'Owner exception decision or candidate changed while confirming');
  writeOnce(path.join(spec.journal, 'final-review-exception.json'), grant);
  return grant;
}

function loadFinalReviewException(spec, coordinate) {
  const grant = readReceipt(path.join(spec.journal, 'final-review-exception.json'));
  requireProof(grant?.decision === 'approve' && grant.owner === spec.owner && isReviewDigest(grant.authorization),
    'Explicit owner exception is missing or denied');
  const scope = reviewExceptionScope(spec, coordinate, grant.scope);
  requireProof(hash(grant.scope) === hash(scope), 'Owner exception is stale or substituted');
  return grant;
}

function successorContext(spec, coordinate, claim) {
  const grant = loadFinalReviewException(spec, coordinate);
  const { invocation, deadlineMs, terminal, submission, history } = grant.scope;
  const priorReviewers = [...history.map(({ session }) => session),
    readReceipt(path.join(spec.journal, 'final-review.json')).session];
  requireProof(claim.policy === hash(spec) && claim.snapshot === coordinate.snapshot &&
    claim.candidate === coordinate.candidate && claim.invocation === invocation &&
    claim.deadlineMs === deadlineMs && claim.owner === spec.owner && claim.terminal === terminal &&
    claim.submission === submission && claim.exception === hash(grant) &&
    hash(claim.priorReviewers) === hash(priorReviewers), 'Successor review claim differs from owner exception');
  return { priorReviewers, findings: readReceipt(path.join(spec.journal, 'final-review.json')).findings };
}

function reserveFinalReviewException(spec, packet, { approval, invocation, submission }) {
  requireProof(hash(finalPacket(spec)) === hash(packet) && readAcceptedRef(spec.target) === spec.base &&
    !readReceipt(path.join(spec.journal, 'final-intent.json')), 'Successor review requires the exact quarantined candidate');
  const coordinate = reviewCoordinates(packet);
  const grant = loadFinalReviewException(spec, coordinate);
  requireProof(approval === hash(grant) && invocation === grant.scope.invocation && submission === grant.scope.submission,
    'Successor invocation or submission differs from owner exception');
  const claimPath = path.join(spec.journal, 'final-review-successor-dispatch.json');
  requireProof(!readReceipt(claimPath), 'Owner exception already consumed');
  const claim = { id: randomUUID(), policy: hash(spec), snapshot: coordinate.snapshot, candidate: coordinate.candidate,
    owner: spec.owner, invocation, submission, deadlineMs: grant.scope.deadlineMs, terminal: grant.scope.terminal,
    exception: approval, priorReviewers: [...grant.scope.history.map(({ session }) => session),
      readReceipt(path.join(spec.journal, 'final-review.json')).session] };
  writeOnce(claimPath, claim);
  return claim;
}

function reviewExecutionProof(spec, snapshot, candidate, execution, claim, recordObservation = () => {}) {
  requireProof(claim && claim.policy === hash(spec) && claim.snapshot === snapshot && claim.candidate === candidate &&
    Number.isSafeInteger(claim.deadlineMs) && claim.deadlineMs > 0 && claim.deadlineMs <= 240000 &&
    (claim.exception ? claim.owner === spec.owner :
      claim.deadlineMs === defaultReviewDeadlineMs ? claim.owner === null : claim.owner === spec.owner),
  'Missing or stale final review dispatch claim');
  requireProof(execution && execution.claim === hash(claim) && execution.invocation === claim.invocation &&
    execution.deadlineMs === claim.deadlineMs && isReviewDigest(execution.transcript) &&
    (!claim.exception || execution.submission === claim.submission),
  'Missing or mismatched final review execution evidence');
  if (spec.reviewMode === structuredReview.mode) {
    const launch = qualifiedClaudeLaunch(claim.structured);
    requireProof(claim.invocation === hash(launch) && claim.deadlineMs === structuredReview.deadlineMs &&
      execution.structured === claim.invocation && execution.submission === launch.submission && execution.launches === 1,
    'Missing or mismatched trusted structured review execution evidence');
  } else requireProof(spec.reviewMode === undefined && claim.structured === undefined, 'Unsupported final review mode');
  recordObservation();
  requireProof(Number.isSafeInteger(execution.elapsedMs) && execution.elapsedMs >= 0 && execution.elapsedMs <= claim.deadlineMs &&
    execution.exitCode === 0 && execution.signal === null && execution.timedOut === false && execution.reaped === true,
  'Final review did not complete within its authorised deadline');
  return claim;
}

function promoteFinal(spec, packet, events, authors, { afterRef = () => {}, execution } = {}) {
  requireProof(hash(finalPacket(spec)) === hash(packet), 'Final-wave evidence is stale');
  const auditSessions = packet.phaseAudits?.map(({ session }) => session) ?? [];
  const successor = readReceipt(path.join(spec.journal, 'final-review-successor-dispatch.json'));
  const context = successor ? successorContext(spec, reviewCoordinates(packet), successor) : null;
  const prefix = successor ? 'final-review-successor' : 'final-review';
  const claim = successor ?? readReceipt(path.join(spec.journal, 'final-review-dispatch.json'));
  const approval = readReceipt(path.join(spec.journal, 'checkpoint.json'));
  const reservation = readReceipt(path.join(spec.journal, 'execution.json'));
  requireProof(approval?.decision === 'approve' && approval.owner === spec.owner &&
    reservation?.checkpoint === approval.checkpoint && reservation.policy === hash(spec) && reservation.tip === packet.tip &&
    reservation.session === authors.at(-1), 'Completed owner-authorised dispatch required');
  const executionPath = path.join(spec.journal, prefix + '-execution.json');
  const retained = readReceipt(executionPath);
  const observed = execution ?? retained;
  const structured = spec.reviewMode === structuredReview.mode;
  const matchTranscript = () => requireProof(
    (structured ? Buffer.isBuffer(events) && observed.transcript === digest(events) : observed.transcript === hash(events)) &&
    (!retained || hash(retained) === hash(observed)),
    'Final review transcript or retained execution differs');
  reviewExecutionProof(spec, packet.bound.snapshot, packet.tip, observed, claim, () => {
    matchTranscript();
    if (successor || structured) writeOnce(executionPath, observed);
  });
  const excluded = [...authors, ...auditSessions];
  const response = structured
    ? claudeStructuredReceipt(events, packet.bound, spec.reviewPriorFindings ?? [], [...excluded, ...claim.priorReviewers])
    : nativeReviewReceipt(events, packet.bound, excluded, claim.priorReviewers,
      { format: 'json-result', terminalFindings: context?.findings });
  const receipt = { ...(structured ? { ...response.response, session: response.session,
    structured: claim.invocation, reportedTurns: response.reportedTurns } : response),
    deadlineMs: claim.deadlineMs, claim: hash(claim), execution: hash(observed) };
  if (successor) receipt.exception = successor.exception;
  const { target, source, base, journal } = spec;
  writeOnce(executionPath, observed);
  writeOnce(path.join(journal, prefix + '.json'), receipt);
  requireProof(receipt.verdict === 'PASS', 'Independent final-wave PASS required');
  const intent = { base, tip: packet.tip, tree: packet.tree, snapshot: packet.bound.snapshot, receipt };
  if (localPlanning(spec)) {
    intent.local = { policy: hash(spec), target, planning: packet.planning.id, diff: digest(packet.diff),
      audits: packet.phaseAudits.map(hash), completion: hash(packet.planning.completion) };
  }
  const intentPath = path.join(journal, 'final-intent.json');
  const previous = readReceipt(intentPath);
  const accepted = readAcceptedRef(target);
  if (spec.projectVerification !== undefined) {
    intent.verifiedAt = previous?.verifiedAt ?? Date.now();
    intent.local.verification = hash(packet.tests);
    intent.local.verificationPlanning = packet.phaseAudits[0].inputPlanning;
  }
  const completePath = path.join(journal, 'final-complete.json');
  const recorded = readReceipt(completePath);
  const completion = { tip: packet.tip, tree: packet.tree, intent: hash(intent) };
  if (intent.local) completion.planning = intent.local.planning;
  if (recorded) {
    requireProof(previous && hash(previous) === hash(intent) && hash(recorded) === hash(completion) &&
      accepted === packet.tip, 'Completed final promotion or accepted ref changed');
    return recorded;
  }
  requireProof(previous ? hash(previous) === hash(intent) : accepted === base,
    'Final recovery requires the prior matching promotion intent');
  writeOnce(intentPath, intent);
  if (readAcceptedRef(target) === base) {
    git(target, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--', source, packet.tip);
    requireProof(gitText(target, 'rev-list', '--parents', base + '..' + packet.tip) === packet.tip + ' ' + base &&
      gitText(target, 'rev-parse', packet.tip + '^{tree}') === packet.tree, 'Fetched candidate differs from review');
    if (intent.local) requirePrivateSourceHistory(target, packet.tip);
    requireProof(hash(finalPacket(spec)) === hash(packet), 'Final-wave evidence changed before promotion');
    git(target, 'update-ref', '--no-deref', acceptedRef, packet.tip, base);
    afterRef();
  }
  requireProof(readAcceptedRef(target) === packet.tip &&
    gitText(target, 'rev-parse', packet.tip + '^{tree}') === packet.tree, 'Accepted final completion changed');
  writeOnce(completePath, completion);
  return completion;
}

function requireAuditDispatch(spec) {
  validateDirectories(spec);
  const approval = readReceipt(path.join(spec.journal, 'checkpoint.json'));
  const anchor = readReceipt(path.join(spec.journal, 'phase-approval.json'));
  requireProof(approval?.decision === 'approve' && approval.owner === spec.owner &&
    anchor?.checkpoint === approval.checkpoint && anchor.policy === hash(spec), 'No authorised phase implementation dispatch');
  return approval;
}

async function auditFinalStep(spec, step, run) {
  requireAuditDispatch(spec);
  return runAuditedStep(spec, step, run);
}

function reconcileFinalCompletion(enrollment) {
  const { spec } = enrollment;
  requireAuditDispatch(spec);
  const file = (name) => path.join(spec.journal, name);
  const checkpoint = readReceipt(file('phase-approval.json'));
  const process = readReceipt(file('implementation-live-process.json'));
  const exit = readReceipt(file('implementation-live-exit.json'));
  const result = readReceipt(file('implementation-live-result.json'));
  requireProof(!fs.existsSync(file('final-review-dispatch.json')) && !fs.existsSync(file('final-intent.json')) &&
    hash(JSON.parse(fs.readFileSync(file('dispatch'), 'utf8'))) === hash(checkpoint) &&
    process?.launches === 1 && process.wave?.phase === checkpoint.phase && process.wave.wave === checkpoint.wave &&
    process.role?.runtime === 'codex' && process.role.subscription === 'ChatGPT' && process.role.model === 'gpt-6.1-terra' &&
    process.role.effort === 'medium' && process.role.deadlineMs === 150000 &&
    process.role.invocation === process.invocation && /^[a-f0-9]{64}$/.test(process.invocation) &&
    exit?.launches === 1 && exit.exitCode === 0 && exit.signal === null && exit.timedOut === false &&
    exit.lifecycle?.reaped === true && !exit.lifecycle.error && Number.isSafeInteger(exit.elapsedMs) &&
    exit.elapsedMs >= 0 && exit.elapsedMs <= process.role.deadlineMs,
  'Original bounded Codex implementation evidence did not settle successfully');
  const stream = fs.readFileSync(file('implementation-live.ndjson'));
  requireProof(stream.length > 0 && stream.length <= 2097152 && stream.at(-1) === 10 &&
    digest(stream) === result?.transcript, 'Retained implementation transcript differs');
  const events = stream.toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  const threads = events.filter((e) => e.type === 'thread.started');
  requireProof(threads.length === 1 && threads[0].thread_id === result.session &&
    events.filter((e) => e.type === 'turn.completed').length === 1 &&
    !events.some((e) => e.type === 'turn.failed' || e.item?.type === 'collab_tool_call'),
  'Retained implementation completion protocol differs');
  const completion = reconcileAuditedCompletion(enrollment);
  const execution = settleFinalExecution(spec, checkpoint, {
    kind: 'native-codex', session: result.session, exitCode: 0, reaped: true, timedOut: false, limited: false,
  });
  return { completion, execution, dispatch: 'none' };
}

function completeFinalAudits(spec) {
  requireAuditDispatch(spec);
  return completeAuditedPhase(spec);
}

function recoverNyquistAudit(spec, capture, expected, options) {
  const approval = requireAuditDispatch(spec);
  return recoverNyquist(spec, approval, capture, expected, options);
}

function invalidateFinalSecurityAudit(spec) {
  requireAuditDispatch(spec);
  return invalidateSecurityAudit(spec);
}

function inspectFinalSecuritySuccessor(spec) {
  requireAuditDispatch(spec);
  return inspectSecuritySuccessor(spec);
}

function recordFinalSecuritySuccessor(spec, approval) {
  requireAuditDispatch(spec);
  return recordSecuritySuccessor(spec, approval);
}

async function auditFinalSecuritySuccessor(spec, run) {
  requireAuditDispatch(spec);
  return runSecuritySuccessor(spec, run);
}

function resumeFinal(spec, checkout, { gsdToolsPath, afterFile } = {}) {
  requireProof(localPlanning(spec), 'Private planning re-entry requires explicit local final policy');
  requireProof(localRepository(spec.target) === spec.target && privateDir(spec.journal) === spec.journal &&
    !encloses(spec.target, spec.journal) && !encloses(spec.journal, spec.target), 'Invalid final re-entry evidence location');
  checkout = privateDir(checkout);
  requireProof([spec.source, spec.target, spec.journal].every((directory) =>
    !encloses(directory, checkout) && !encloses(checkout, directory)), 'Re-entry checkout must be isolated');
  const { target, journal, base } = spec;
  const intent = readReceipt(path.join(journal, 'final-intent.json'));
  const successor = readReceipt(path.join(journal, 'final-review-successor-dispatch.json'));
  const prefix = successor ? 'final-review-successor' : 'final-review';
  const review = readReceipt(path.join(journal, prefix + '.json'));
  requireProof(intent?.local?.policy === hash(spec) && intent.local.target === target && intent.base === base &&
    intent.receipt.verdict === 'PASS' && intent.snapshot === intent.receipt.snapshot &&
    hash(review) === hash(intent.receipt) && readAcceptedRef(target) === intent.tip,
  'Accepted local final promotion intent is missing or changed');
  if (successor) {
    successorContext(spec, { snapshot: intent.snapshot, candidate: intent.tip, tree: intent.tree,
      planning: intent.local.planning }, successor);
    requireProof(review.exception === successor.exception, 'Accepted review exception differs');
  }
  const observed = readReceipt(path.join(journal, prefix + '-execution.json'));
  const reviewClaim = successor ?? readReceipt(path.join(journal, 'final-review-dispatch.json'));
  if (observed || review.execution || review.claim || reviewClaim) {
    const claim = reviewExecutionProof(spec, intent.snapshot, intent.tip, observed, reviewClaim);
    requireProof(review.claim === hash(claim) && review.execution === hash(observed) && review.deadlineMs === claim.deadlineMs &&
      (spec.reviewMode !== structuredReview.mode || review.structured === claim.invocation),
      'Accepted review execution evidence changed');
  } else {
    const legacyCompletion = readReceipt(path.join(journal, 'final-complete.json'));
    requireProof(spec.reviewMode === undefined && legacyCompletion?.intent === hash(intent) && legacyCompletion.tip === intent.tip &&
      legacyCompletion.tree === intent.tree && legacyCompletion.planning === intent.local.planning,
    'Historical review without deadline evidence requires completed acceptance');
  }
  validateRetainedHistory(target, { base, tip: intent.tip, tree: intent.tree, diff: intent.local.diff, commits: [intent.tip] });
  requirePrivateSourceHistory(target, intent.tip);
  const snapshot = readLocalPlanning(spec, intent.local.planning, intent.tip, target);
  let verification;
  if (spec.projectVerification !== undefined) {
    requireProof(Number.isSafeInteger(intent.verifiedAt) && intent.verifiedAt <= Date.now(), 'Accepted verification time changed');
    verification = projectChecks(spec, { candidate: intent.tip, tree: intent.tree, planning: intent.local.verificationPlanning },
      { root: target, clock: intent.verifiedAt });
    requireProof(hash(verification) === intent.local.verification, 'Accepted verification evidence changed');
  }
  const completion = readReceipt(path.join(journal, 'phase-completion-result.json'));
  const claim = readReceipt(path.join(journal, 'phase-completion-dispatch.json'));
  const execution = readReceipt(path.join(journal, 'execution.json'));
  const approval = readReceipt(path.join(journal, 'checkpoint.json'));
  requireProof(approval?.decision === 'approve' && approval.owner === spec.owner && execution?.checkpoint === approval.checkpoint &&
    execution.policy === hash(spec) && execution.tip === intent.tip && execution.planning === intent.local.planning,
  'Local final owner or execution evidence changed');
  requireProof(completion?.outputPlanning === intent.local.planning && hash(completion) === intent.local.completion &&
    claim?.policy === hash(spec) && claim.candidate === intent.tip && claim.phase === spec.phase &&
    completion.claim === hash(claim), 'Accepted native completion receipt changed');
  for (const file of spec.completionPaths) requireProof(digest(planningBlob(snapshot, file)) === completion.files?.[file],
    'Accepted private completion bytes changed');
  function verify(root) {
    requireProof(localRepository(root) === root && gitText(root, 'symbolic-ref', 'HEAD') === branch &&
      sourceDiskProof(root, true, 'HEAD') === intent.tip && captureLocalPlanning(spec, root).id === intent.local.planning,
    'Restored source or private planning differs from acceptance');
    const beforeCompletion = readLocalPlanning(spec, claim.planning, intent.tip, root);
    verifyLocalRequirementsCompletion(spec, beforeCompletion, snapshot, root);
    const audits = verifyRestoredAudits(spec, root, intent.tip, snapshot, intent.local.audits);
    verifyCompletionReconciliation(spec, completion, claim, audits, verification);
    requireProof(claim.planning === audits.at(-1).outputPlanning &&
      (spec.projectVerification === undefined || audits[0].inputPlanning === intent.local.verificationPlanning),
    'Accepted local completion input changed');
    const state = readGsdState(root, { gsdToolsPath });
    requireProof(state.phases.find(({ id }) => id === spec.phase)?.complete && state.nextPhase === spec.dependentPhase,
      'Native GSD did not recognise restored final completion');
    return state;
  }
  if (!fs.readdirSync(checkout).length) {
    // Publish a fully verified checkout as a unit. An interruption can leave a
    // private staging directory, but never a partially restored continuation.
    const staging = fs.mkdtempSync(path.join(path.dirname(checkout), '.relay-final-'));
    try {
      git(staging, 'init', '-q', '-b', 'relay-review-prototype');
      git(staging, 'fetch', '--no-tags', '--no-auto-maintenance', '--', target, intent.tip);
      git(staging, 'checkout', '-q', '-B', 'relay-review-prototype', intent.tip);
      restorePlanning(staging, snapshot.files, afterFile);
      verify(staging);
      requireProof(!fs.readdirSync(checkout).length && readAcceptedRef(target) === intent.tip,
        'Re-entry destination or accepted source changed before restoration');
      fs.renameSync(staging, checkout);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  const state = verify(checkout);
  requireProof(readAcceptedRef(target) === intent.tip, 'Accepted source changed during private restoration');
  const receipt = { tip: intent.tip, tree: intent.tree, intent: hash(intent), planning: intent.local.planning };
  writeOnce(path.join(journal, 'final-complete.json'), receipt);
  return { ...receipt, state, dispatch: 'disabled' };
}

module.exports = { reconcileFinalCompletion, resumeFinal, inspectFinalSecuritySuccessor, recordFinalSecuritySuccessor, auditFinalSecuritySuccessor, invalidateFinalSecurityAudit, recoverNyquistAudit, inspectCheckpoint, recordCheckpoint, dispatchFinal, auditFinalStep, completeFinalAudits, finalPacket, reserveFinalReview, inspectFinalReviewException, recordFinalReviewException, reserveFinalReviewException, promoteFinal };
