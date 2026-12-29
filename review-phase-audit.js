'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { git, gitText, createAuditCommit, readAcceptedRef, readReceipt, restorePlanning, writeOnce } = require('./review-integration.js');
const { verifySourceFiles } = require('./review-prototype.js');
const { captureGsdCompletion, readGsdFrontmatter, readGsdHooks, readGsdWorkflow, queryGsdPhaseAudit, readGsdState, phaseKey } = require('./gsd.js');
const { validateNyquistEvidence } = require('./review-nyquist-evidence.js');
const { digest, hash, requireProof } = require('./review-wave.js');
const { localPlanning, captureLocalPlanning, storeLocalPlanning, readLocalPlanning, planningBlob,
  planningChange, localApproval, verifyLocalRequirementsCompletion } = require('./review-local-planning.js');

const { projectChecks } = require('./review-verification.js');
const { checkCompletionSyntax, completionSyntaxPath, completionSyntaxCommand } = require('./review-operator.js');

const steps = ['nyquist', 'security', 'verifier'];
const artifacts = { nyquist: 'VALIDATION.md', security: 'SECURITY.md', verifier: 'VERIFICATION.md' };
const skills = { nyquist: 'validate-phase', security: 'secure-phase' };
const rejectedSecurityRef = 'refs/relay-integration/invalidated-security';
const successorSlot = 'security-successor';

function diskProof(root, ...args) {
  return sourceDiskProof(root, false, ...args);
}

function sourceDiskProof(root, local, ...args) {
  const tracked = gitText(root, 'ls-files', '-v', '-z').split('\0').filter(Boolean);
  const status = gitText(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching');
  requireProof(tracked.every((entry) => entry.startsWith('H ')) && (local ? status === '!! .planning/\0' : status === ''),
    'Qualification checkout is not clean');
  verifySourceFiles(root, { trackedPlanning: !local });
  return gitText(root, 'rev-parse', ...args);
}

function phaseAuditPolicy(spec) {
  if (spec.phaseAudit === undefined) {
    requireProof(spec.phaseAuditTransport === undefined, 'Audit transport requires the explicit phase audit policy');
    return;
  }
  requireProof(spec.phaseAudit === true && [undefined, 'offline-synthetic', 'native-gsd'].includes(spec.phaseAuditTransport) && /^[1-9][0-9]*$/.test(spec.phase) &&
    /^\.planning\/phases\/[0-9][a-zA-Z0-9_.-]*\/[0-9]+-VERIFICATION\.md$/.test(spec.verification),
  'Unsupported phase audit policy or scope');
  const allowed = ['.planning/REQUIREMENTS.md', '.planning/ROADMAP.md', '.planning/STATE.md', '.planning/state.json'];
  requireProof(Array.isArray(spec.completionPaths) && spec.completionPaths.length > 0 &&
    spec.completionPaths.every((file) => allowed.includes(file)), 'Unsupported phase completion metadata scope');
  const { source, base } = spec;
  const configPath = '.planning/config.json';
  const local = localPlanning(spec);
  const bytes = local ? fs.readFileSync(path.join(source, configPath)) : git(source, 'show', base + ':' + configPath);
  const config = JSON.parse(bytes);
  requireProof(config.commit_docs === !local && config.workflow?.nyquist_validation === true &&
    config.workflow?.security_enforcement === true && config.workflow?.auto_advance === false &&
    config.workflow?._auto_chain_active !== true &&
    (local || bytes.equals(git(source, 'show', 'HEAD:' + configPath))) &&
    !process.env.GSD_WORKSTREAM && !process.env.GSD_PROJECT &&
    !['active-workstream', 'workstreams', 'projects'].some((name) =>
      fs.lstatSync(path.join(source, '.planning', name), { throwIfNoEntry: false })),
  local ? 'Audited phases require explicit flat local planning and audit settings' :
    'Audited phases require stable flat tracked planning and explicit audit settings');
  const nativePhase = queryGsdPhaseAudit(source, 'init.phase-op', spec.phase);
  requireProof(nativePhase.phase_found === true && typeof nativePhase.phase_number === 'string' &&
    phaseKey(nativePhase.phase_number) === spec.phase && nativePhase.phase_dir === path.dirname(path.join(source, spec.verification)),
  'Phase audit scope disagrees with native GSD');
  for (const point of ['verify:pre', 'verify:post', 'execute:post']) {
    const observed = readGsdHooks(source, point);
    const expected = point === 'verify:post' ? steps.slice(0, -1) : [];
    requireProof(observed.point === point && Array.isArray(observed.activeHooks) &&
      !observed.skippedHooks?.length && observed.activeHooks.length === expected.length &&
      observed.activeHooks.every((hook, index) => hook.capId === expected[index] &&
        hook.kind === 'step' && hook.ref?.skill === skills[hook.capId] && hook.onError === 'halt' &&
        Array.isArray(hook.produces) && hook.produces.length === 1 && hook.produces[0] === artifacts[hook.capId]),
    'Unsupported effective GSD audit hooks at ' + point);
  }
}

function reportName(spec, step) {
  return spec.verification.replace(/VERIFICATION\.md$/, artifacts[step]);
}

const securityThresholds = ['critical', 'high', 'medium', 'low', 'none'];

function securityPolicy(spec) {
  const pinned = JSON.parse(localPlanning(spec) ?
    planningBlob(localApproval(spec), '.planning/config.json') :
    git(spec.source, 'show', spec.base + ':.planning/config.json')).workflow;
  const effective = readGsdWorkflow(spec.source);
  const policy = { asvsLevel: effective.security_asvs_level, blockOn: effective.security_block_on };
  requireProof(pinned?.security_enforcement === true && effective.security_enforcement === true &&
    [1, 2, 3].includes(policy.asvsLevel) && securityThresholds.includes(policy.blockOn) &&
    pinned.security_asvs_level === policy.asvsLevel && pinned.security_block_on === policy.blockOn,
  'Effective security policy is missing, malformed or different from the pinned policy');
  return policy;
}

function securityReportPolicy(body, header, data, expected) {
  const declared = { asvsLevel: data.asvs_level ?? null, blockOn: data.block_on ?? null };
  const footer = [...body.matchAll(/(?:only open threats at or above `?(critical|high|medium|low|none)`? count toward threats_open|open — below (critical|high|medium|low|none) threshold)/gi)]
    .map(([, countThreshold, openThreshold]) => (countThreshold ?? openThreshold).toLowerCase());
  const valid = ['asvs_level', 'block_on'].every((key) =>
    header?.split(/\r?\n/).filter((line) => line.startsWith(key + ':')).length === 1) &&
    [expected.asvsLevel, String(expected.asvsLevel)].includes(declared.asvsLevel) &&
    declared.blockOn === expected.blockOn && footer.every((threshold) => threshold === expected.blockOn);
  return { valid, declared, footer };
}

function reportProof(spec, step, tip, expectedSecurityPolicy, planning) {
  const { source, verification, phase } = spec;
  const report = reportName(spec, step);
  const listing = planning ? planning.files.map(({ name }) => '.planning/' + name).filter((name) =>
    name.startsWith(path.dirname(verification) + '/')) :
    gitText(source, 'ls-tree', '-r', '--name-only', '-z', tip, '--', path.dirname(verification)).split('\0');
  requireProof(hash(listing.filter((file) => path.basename(file).endsWith(artifacts[step]))) === hash([report]),
    'Missing or ambiguous phase ' + step + ' report');
  const file = path.join(source, report);
  const bytes = planning ? planningBlob(planning, report) : git(source, 'show', tip + ':' + report);
  if (planning) requireProof(bytes.equals(fs.readFileSync(file)), 'Private planning report differs from its snapshot');
  const body = bytes.toString('utf8');
  const header = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const fields = ['phase', 'status', step === 'nyquist' ? 'nyquist_compliant' :
    step === 'security' ? 'threats_open' : 'covered_files'];
  if (step === 'verifier') fields.push('covered_digest');
  requireProof(header && fields.every((field) => header.split(/\r?\n/).filter((line) =>
    new RegExp('^' + field + '\\s*:').test(line)).length === 1), 'Malformed phase ' + step + ' frontmatter');
  const data = readGsdFrontmatter(source, file);
  const nativeName = path.basename(path.dirname(verification));
  const phaseMatches = step === 'verifier'
    ? data.phase === nativeName
    : (typeof data.phase === 'string' || Number.isSafeInteger(data.phase)) && phaseKey(String(data.phase)) === phase;
  requireProof(phaseMatches, 'Phase audit report identifies another phase');
  if (step === 'nyquist') {
    requireProof(data.status === 'validated' && [true, 'true'].includes(data.nyquist_compliant), 'Nyquist audit has unresolved coverage');
  } else if (step === 'security') {
    const policy = expectedSecurityPolicy ?? securityPolicy(spec);
    requireProof(bytes.equals(fs.readFileSync(file)) && securityReportPolicy(body, header, data, policy).valid,
      'Security report policy is missing, malformed or different from the approved policy');
    requireProof(data.status === 'verified' && [0, '0'].includes(data.threats_open), 'Security audit has unresolved findings');
  } else {
    const directory = path.dirname(verification);
    const status = queryGsdPhaseAudit(source, 'verification.status', directory);
    const required = steps.slice(0, -1).map((audit) => reportName(spec, audit));
    const tracked = new Set(gitText(source, 'ls-tree', '-r', '--name-only', '-z', tip).split('\0'));
    requireProof(status.status === 'passed' && status.staleCheckIndeterminate !== true &&
      /^v4:sha256:[0-9a-f]{64}$/.test(data.covered_digest) &&
      Array.isArray(data.covered_files) && data.covered_files.length <= 512 &&
      data.covered_files.every((name) => {
        if (!planning || !name.startsWith('.planning/')) return tracked.has(name);
        return planningBlob(planning, name).equals(fs.readFileSync(path.join(source, name)));
      }) &&
      required.every((name) => data.covered_files.includes(name)), 'Verifier did not pass with coverage of required audits');
    const fingerprint = queryGsdPhaseAudit(source, 'verification.fingerprint', directory, ...data.covered_files);
    requireProof(fingerprint.covered_digest === data.covered_digest &&
      hash(fingerprint.covered_files) === hash(data.covered_files), 'Unverifiable native fingerprint');
  }
  return planning ? digest(bytes) : gitText(source, 'rev-parse', tip + ':' + report);
}

function changedBetween(root, before, after) {
  const files = git(root, 'diff', '--name-only', '--no-renames', '-z', before, after).toString('utf8').split('\0');
  requireProof(files.pop() === '', 'Invalid phase audit scope');
  return files;
}

function stepPath(spec, slot, record) {
  return path.join(spec.journal, slot + '-phase-' + record + '.json');
}

function readStep(spec, step, slot = step) {
  const entry = readReceipt(stepPath(spec, slot, 'result'));
  const claim = readReceipt(stepPath(spec, slot, 'dispatch'));
  requireProof(entry && claim && claim.step === step && claim.policy === hash(spec) && claim.before === entry.before &&
    entry.claim === hash(claim), 'Missing or conflicting settled phase ' + step + ' evidence');
  return { entry, claim };
}

function securityInvalidationPath(spec) {
  return path.join(spec.journal, 'security-phase-invalidation.json');
}

function loadStep(spec, step) {
  const invalidation = step === 'security' && readReceipt(securityInvalidationPath(spec));
  const slot = invalidation ? successorSlot : step;
  if (invalidation) requireProof(readReceipt(stepPath(spec, slot, 'result')), 'Security audit receipt is invalidated; successor has not settled');
  const { entry, claim } = readStep(spec, step, slot);
  let planning;
  if (localPlanning(spec)) {
    const input = readLocalPlanning(spec, claim.planning, entry.before);
    planning = readLocalPlanning(spec, entry.outputPlanning, entry.after);
    const report = reportName(spec, step);
    planningChange(input, planning, [report]);
    requireProof(entry.before === entry.after && entry.inputTree === input.tree && entry.outputTree === planning.tree &&
      entry.inputPlanning === claim.planning && entry.blob === digest(planningBlob(planning, report)) &&
      !input.files.some(({ name }) => '.planning/' + name === report), 'Private audit receipt provenance changed');
  }
  if (step === 'security') {
    if (invalidation) {
      validateSecuritySuccessorClaim(spec, claim);
      requireAuditCommit(spec, step, entry);
    }
    const policy = securityPolicy(spec);
    requireProof(entry.blob === reportProof(spec, step, entry.after, policy, planning) &&
      hash(claim.securityPolicy ?? null) === hash(policy) && hash(entry.securityPolicy ?? null) === hash(policy),
    'Security audit receipt is not bound to the approved policy');
  }
  return entry;
}

function requireAuditCommit(spec, step, entry) {
  const { source } = spec;
  const report = reportName(spec, step);
  requireProof(gitText(source, 'rev-list', '--parents', entry.before + '..' + entry.after) === entry.after + ' ' + entry.before &&
    hash(changedBetween(source, entry.before, entry.after)) === hash([report]) &&
    gitText(source, 'rev-parse', entry.after + ':' + report) === entry.blob &&
    gitText(source, 'rev-parse', entry.after + '^{tree}') === entry.outputTree &&
    gitText(source, 'rev-parse', entry.before + '^{tree}') === entry.inputTree, 'Phase audit receipt evidence changed');
  return report;
}

function invalidateSecurityAudit(spec) {
  requireProof(!localPlanning(spec), 'Historical security invalidation is qualified for committed planning only');
  const { source, target, base, phase } = spec;
  const { entry, claim } = readStep(spec, 'security');
  requireProof(spec.phaseAudit === true && claim.phase === phase && diskProof(source, 'HEAD') === entry.after &&
    readAcceptedRef(target) === base && diskProof(target, 'HEAD') === base, 'Security invalidation scope changed');
  phaseAuditPolicy(spec);
  const report = requireAuditCommit(spec, 'security', entry);
  const approvedPolicy = securityPolicy(spec);
  const body = git(source, 'show', entry.after + ':' + report).toString('utf8');
  const header = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const data = readGsdFrontmatter(source, path.join(source, report));
  const observed = securityReportPolicy(body, header, data, approvedPolicy);
  requireProof(!observed.valid, 'Security report policy matches the approved policy');
  const invalidation = { status: 'invalidated', step: 'security', claim: hash(claim), receipt: hash(entry),
    after: entry.after, blob: entry.blob, approvedPolicy, declared: observed.declared, footer: observed.footer,
    reason: 'Security report policy does not match the approved policy' };
  writeOnce(securityInvalidationPath(spec), invalidation);
  return invalidation;
}

function securitySuccessorScope(spec) {
  const { source, phase } = spec;
  const invalidation = readReceipt(securityInvalidationPath(spec));
  requireProof(invalidation?.status === 'invalidated' && invalidation.step === 'security', 'Verified security invalidation required');
  const { entry: original, claim } = readStep(spec, 'security');
  const { entry: nyquist, claim: nyquistClaim } = readStep(spec, 'nyquist');
  const policy = securityPolicy(spec);
  requireProof(claim.phase === phase && nyquistClaim.phase === phase && original.before === nyquist.after &&
    invalidation.claim === hash(claim) && invalidation.receipt === hash(original) &&
    invalidation.after === original.after && invalidation.blob === original.blob &&
    hash(invalidation.approvedPolicy) === hash(policy), 'Security successor lineage or policy changed');
  requireAuditCommit(spec, 'security', original);
  requireAuditCommit(spec, 'nyquist', nyquist);
  requireProof(gitText(source, 'for-each-ref', '--format=%(refname)|%(objectname)|%(symref)', '--', rejectedSecurityRef) ===
    rejectedSecurityRef + '|' + original.after + '|', 'Retain the original security commit on its exact private ref');
  return { phase, before: nyquist.after, tree: nyquist.outputTree,
    requirements: gitText(source, 'rev-parse', nyquist.after + ':.planning/REQUIREMENTS.md'),
    criteria: gitText(source, 'rev-parse', nyquist.after + ':CRITERIA.md'),
    securityPolicy: policy, originalClaim: hash(claim), invalidation: hash(invalidation), nyquistReceipt: hash(nyquist) };
}

function successorApprovalPath(spec) {
  return stepPath(spec, successorSlot, 'approval');
}

function approvedSuccessor(spec, scope, record) {
  requireProof(record?.owner === spec.owner && record.decision === 'approve' &&
    record.scope === hash(scope) && Object.keys(record).length === 3,
  'Exact owner authorisation required for the security successor');
}

function inspectSecuritySuccessor(spec) {
  const scope = securitySuccessorScope(spec);
  return { ...scope, approvalScope: hash(scope) };
}

function recordSecuritySuccessor(spec, approval) {
  const scope = securitySuccessorScope(spec);
  approvedSuccessor(spec, scope, approval);
  requireProof(diskProof(spec.source, 'HEAD') === readStep(spec, 'security').entry.after,
    'Record security successor authorisation while the archived invalidated commit is checked out');
  requireProof(hash(invalidateSecurityAudit(spec)) === scope.invalidation,
    'Security invalidation could not be revalidated');
  writeOnce(successorApprovalPath(spec), approval);
}

function validateSecuritySuccessorClaim(spec, claim) {
  const scope = securitySuccessorScope(spec);
  const approval = readReceipt(successorApprovalPath(spec));
  approvedSuccessor(spec, scope, approval);
  // Read the retained original slot directly. loadStep selects the successor for downstream gates.
  requireProof(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claim.id) &&
    claim.id !== readStep(spec, 'security', 'security').claim.id && claim.phase === scope.phase && claim.before === scope.before &&
    hash(claim.securityPolicy) === hash(scope.securityPolicy) && claim.approval === hash(approval) &&
    hash(claim.successor ?? null) === hash(scope), 'Security successor dispatch differs from owner authorisation');
}

async function runSecuritySuccessor(spec, run) {
  requireProof(!localPlanning(spec), 'Historical security successor is qualified for committed planning only');
  const claimPath = stepPath(spec, successorSlot, 'dispatch');
  requireProof(!readReceipt(claimPath) && !readReceipt(stepPath(spec, successorSlot, 'result')),
    'Security successor already dispatched; reconcile the durable record');
  const scope = securitySuccessorScope(spec);
  const approval = readReceipt(successorApprovalPath(spec));
  approvedSuccessor(spec, scope, approval);
  const { source, target, base } = spec;
  requireProof(readAcceptedRef(target) === base && diskProof(target, 'HEAD') === base &&
    diskProof(source, 'HEAD') === scope.before, 'Security successor candidate or accepted base changed');
  requireAuditInput(spec, 'security', scope.before);
  requireProof(reportProof(spec, 'nyquist', scope.before) === readStep(spec, 'nyquist').entry.blob,
    'Original Nyquist report changed before successor');
  const claim = { id: randomUUID(), policy: hash(spec), phase: scope.phase, step: 'security', before: scope.before,
    securityPolicy: scope.securityPolicy, successor: scope, approval: hash(approval) };
  writeOnce(claimPath, claim);
  const observed = await run({ step: claim.step, phase: claim.phase, before: claim.before,
    report: reportName(spec, claim.step), securityPolicy: claim.securityPolicy });
  validateSecuritySuccessorClaim(spec, claim);
  requireProof(hash(readReceipt(claimPath)) === hash(claim), 'Security successor dispatch record changed');
  requireProof(observed?.session !== readStep(spec, 'security').entry.session &&
    observed?.session !== readStep(spec, 'nyquist').entry.session && readAcceptedRef(target) === base &&
    diskProof(target, 'HEAD') === base, 'Security successor session or accepted base is invalid');
  return settleAuditStep(spec, claim, observed, undefined, successorSlot);
}

async function runAuditedStep(spec, step, run) {
  requireProof(spec.phaseAudit === true && steps.includes(step), 'Explicit audited phase step required');
  const { source, target, journal, base, phase } = spec;
  const claimPath = path.join(journal, step + '-phase-dispatch.json');
  const resultPath = path.join(journal, step + '-phase-result.json');
  requireProof(!readReceipt(claimPath) && !readReceipt(resultPath), 'Phase audit already dispatched; reconcile the durable record');
  requireProof(readAcceptedRef(target) === base && diskProof(target, 'HEAD') === base, 'Accepted base moved before phase audit');
  const local = localPlanning(spec);
  const before = sourceDiskProof(source, local, 'HEAD');
  const claim = { id: randomUUID(), policy: hash(spec), phase, step, before };
  if (local) claim.planning = storeLocalPlanning(spec, captureLocalPlanning(spec));
  requireAuditInput(spec, step, before, claim.planning);
  if (step === 'security') claim.securityPolicy = securityPolicy(spec);
  writeOnce(claimPath, claim);
  const observed = await run({ step, phase, before, report: reportName(spec, step),
    ...(claim.securityPolicy ? { securityPolicy: claim.securityPolicy } : {}),
    ...(local ? { planning: claim.planning } : {}) });
  return settleAuditStep(spec, claim, observed);
}

function requireAuditInput(spec, step, before, planning) {
  const { source, base, phase } = spec;
  phaseAuditPolicy(spec);
  const current = readGsdState(source).phases.find(({ id }) => id === phase);
  requireProof(current && !current.roadmapComplete && current.plans.length > 0 && current.plans.every(({ hasSummary }) => hasSummary),
    'Phase must have completed its provisional waves without native closure');
  const index = steps.indexOf(step);
  if (index > 0) {
    const previous = loadStep(spec, steps[index - 1]);
    requireProof(previous.after === before && (!planning || previous.outputPlanning === planning),
      'Phase candidate or private planning changed between audit steps');
  } else {
    const inputs = changedBetween(source, base, before);
    if (planning) {
      const initial = localApproval(spec);
      const current = readLocalPlanning(spec, planning, before);
      planningChange(initial, current, [spec.summary, '.planning/STATE.md', '.planning/state.json']);
      planningBlob(current, spec.summary);
    }
    requireProof(gitText(source, 'merge-base', base, before) === base && before !== base &&
      (planning || inputs.includes(spec.summary)) && inputs.some((file) => !file.startsWith('.planning/')) &&
      inputs.every((file) => (!planning && file === spec.summary) || (!file.startsWith('.planning/') && spec.changed.includes(file))),
    'Provisional implementation changed original audit inputs or exceeded scope');
  }
}

function settleAuditStep(spec, claim, observed, recovery, slot = claim.step) {
  const { source, phase } = spec;
  const { before, step } = claim;
  requireProof(observed?.kind === (spec.phaseAuditTransport ?? 'offline-synthetic') &&
    observed.exitCode === 0 && observed.reaped === true && observed.timedOut === false && observed.limited === false &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(observed.session),
  'Phase ' + step + ' transport did not settle');
  const local = localPlanning(spec);
  const after = sourceDiskProof(source, local, 'HEAD');
  const output = local ? captureLocalPlanning(spec) : null;
  if (local) {
    const input = readLocalPlanning(spec, claim.planning, before);
    const report = reportName(spec, step);
    requireProof(after === before && !input.files.some(({ name }) => '.planning/' + name === report),
      'Local audit changed source or would overwrite prior evidence');
    planningChange(input, output.snapshot, [report]);
  } else requireProof(gitText(source, 'rev-list', '--parents', before + '..' + after) === after + ' ' + before &&
    hash(changedBetween(source, before, after)) === hash([reportName(spec, step)]), 'Phase audit wrote beyond its provisional report');
  requireProof(!readGsdState(source).phases.find(({ id }) => id === phase)?.roadmapComplete,
    'Phase audit advanced native completion');
  const policy = step === 'security' ? securityPolicy(spec) : undefined;
  if (policy) requireProof(hash(claim.securityPolicy ?? null) === hash(policy), 'Security policy changed after dispatch');
  const blob = reportProof(spec, step, after, policy, output?.snapshot);
  if (local) requireProof(captureLocalPlanning(spec).id === output.id &&
    readAcceptedRef(spec.target) === spec.base, 'Local audit inputs or accepted ref changed before settlement');
  const entry = { claim: hash(claim), before, after, blob, session: observed.session, kind: observed.kind,
    inputTree: gitText(source, 'rev-parse', before + '^{tree}'), outputTree: gitText(source, 'rev-parse', after + '^{tree}') };
  if (policy) entry.securityPolicy = policy;
  if (local) {
    entry.inputPlanning = claim.planning;
    entry.outputPlanning = storeLocalPlanning(spec, output);
  }
  if (recovery) entry.recovery = recovery;
  const resultPath = stepPath(spec, slot, 'result');
  const recorded = readReceipt(resultPath);
  if (recorded) {
    requireProof(hash(recorded) === hash(entry), 'Conflicting settled phase audit receipt');
    return recorded;
  }
  writeOnce(resultPath, entry);
  return entry;
}

function recoverNyquist(spec, approval, capture, expected, { afterCommit = () => {} } = {}) {
  requireProof(!localPlanning(spec), 'Nyquist capture recovery is qualified for committed planning only');
  requireProof(spec.phaseAudit === true && spec.phaseAuditTransport === 'native-gsd', 'Only native Nyquist recovery is supported');
  const { source, target, base, phase, journal } = spec;
  const step = 'nyquist';
  const claim = readReceipt(path.join(journal, step + '-phase-dispatch.json'));
  requireProof(claim?.step === step && claim.phase === phase && claim.policy === hash(spec) &&
    typeof claim.id === 'string' && /^[a-f0-9-]{36}$/.test(claim.id) &&
    typeof claim.before === 'string' && /^[a-f0-9]{40}$/.test(claim.before), 'Original Nyquist dispatch claim required');
  const { before } = claim;
  const report = reportName(spec, step);
  const proof = validateNyquistEvidence(spec, claim, approval, report, capture, expected);
  requireProof(readAcceptedRef(target) === base && diskProof(target, 'HEAD') === base &&
    gitText(target, 'rev-parse', base + '^{tree}') === proof.acceptedTree &&
    gitText(source, 'rev-parse', before + '^{tree}') === proof.inputTree, 'Nyquist recovery input or accepted tree changed');
  requireAuditInput(spec, step, before);
  const head = gitText(source, 'rev-parse', 'HEAD');
  const recorded = readReceipt(path.join(journal, step + '-phase-result.json'));
  if (head === before) {
    requireProof(!recorded && git(source, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching').toString('utf8') ===
      'A  ' + report + '\0' &&
      gitText(source, 'ls-files', '-v', '-z').split('\0').filter(Boolean).every((entry) => entry.startsWith('H ')),
    'Nyquist recovery requires the exact staged addition and no unrelated changes');
    verifySourceFiles(source, { trackedPlanning: true });
  } else {
    diskProof(source, 'HEAD');
  }
  const tree = gitText(source, head === before ? 'write-tree' : 'rev-parse', ...(head === before ? [] : [head + '^{tree}']));
  const file = path.join(source, report);
  const stat = fs.lstatSync(file);
  const header = capture.report.toString('utf8').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  requireProof(header?.split(/\r?\n/).filter((line) => /^candidate\s*:/.test(line)).length === 1,
    'Ambiguous Nyquist report candidate');
  requireProof(hash(changedBetween(source, before, tree)) === hash([report]) &&
    gitText(source, 'ls-tree', tree, '--', report).startsWith('100644 blob ') &&
    stat.isFile() && stat.nlink === 1 && stat.size === capture.report.length && fs.realpathSync(file) === file &&
    capture.report.equals(fs.readFileSync(file)) && capture.report.equals(git(source, 'show', tree + ':' + report)) &&
    readGsdFrontmatter(source, file).candidate === before, 'Nyquist report or staged bytes changed');
  reportProof(spec, step, tree);
  const commit = createAuditCommit(source, tree, before, 'Recover provisional Nyquist audit\n\nDispatch: ' + claim.id +
    '\nCapture: ' + expected, proof.date);
  requireProof(head === before || head === commit, 'Nyquist recovery HEAD does not match the original claim');
  if (head === before) {
    requireProof(readAcceptedRef(target) === base, 'Accepted base moved during Nyquist recovery');
    try {
      git(source, 'update-ref', '--no-deref', 'refs/heads/relay-review-prototype', commit, before);
    } catch (error) {
      requireProof(gitText(source, 'rev-parse', 'HEAD') === commit, error.message);
    }
    afterCommit();
  }
  requireProof(diskProof(source, 'HEAD') === commit && readAcceptedRef(target) === base, 'Nyquist recovery state changed before settlement');
  return settleAuditStep(spec, claim, { kind: 'native-gsd', exitCode: 0, reaped: true,
    timedOut: false, limited: false, session: proof.session }, expected);
}

function completionAudits(spec, candidate, input) {
  phaseAuditPolicy(spec);
  const receipts = steps.map((step) => loadStep(spec, step));
  requireProof(receipts.at(-1).after === candidate && readAcceptedRef(spec.target) === spec.base &&
    (!input || input.id === receipts.at(-1).outputPlanning) &&
    receipts.every((entry, index) => entry.blob === reportProof(spec, steps[index], candidate, undefined, input?.snapshot)),
  'Phase audit inputs changed before native completion');
  return receipts;
}

function settleCompletion(spec, claim, input, reconciliation) {
  const { source, journal, completionPaths } = spec;
  const files = Object.fromEntries(completionPaths.map((file) => {
    const full = path.join(source, file);
    const stat = fs.lstatSync(full);
    requireProof(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024 && fs.realpathSync(full) === full,
      'Unsafe native phase completion artifact');
    return [file, digest(fs.readFileSync(full))];
  }));
  const completion = { claim: hash(claim), files, candidate: claim.candidate };
  if (input) {
    const output = captureLocalPlanning(spec);
    requireProof(sourceDiskProof(source, true, 'HEAD') === claim.candidate && output.snapshot.source === claim.candidate &&
      readAcceptedRef(spec.target) === spec.base, 'Native completion changed local source or accepted base');
    planningChange(input.snapshot, output.snapshot, completionPaths);
    verifyLocalRequirementsCompletion(spec, input.snapshot, output.snapshot);
    completion.outputPlanning = storeLocalPlanning(spec, output);
  }
  if (reconciliation) completion.reconciliation = hash(reconciliation);
  writeOnce(path.join(journal, 'phase-completion-result.json'), completion);
  return completion;
}

function committedCompletionIdentity(spec) {
  const files = spec.completionPaths.map((name) => {
    const file = path.join(spec.source, name);
    return [name, fs.existsSync(file) ? digest(fs.readFileSync(file)) : null];
  });
  return hash({ head: gitText(spec.source, 'rev-parse', 'HEAD'), files });
}

function completeAuditedPhase(spec) {
  const { source, journal, phase, dependentPhase } = spec;
  const local = localPlanning(spec);
  const candidate = sourceDiskProof(source, local, 'HEAD');
  const input = local ? captureLocalPlanning(spec) : null;
  completionAudits(spec, candidate, input);
  const claimPath = path.join(journal, 'phase-completion-dispatch.json');
  requireProof(!readReceipt(claimPath), 'Native phase completion already dispatched');
  const claim = { id: randomUUID(), policy: hash(spec), candidate, phase };
  if (input) claim.planning = input.id;
  const before = input?.id ?? committedCompletionIdentity(spec);
  writeOnce(claimPath, claim);
  const result = captureGsdCompletion(source, phase, (process) => {
    let after = null;
    try {
      after = local ? storeLocalPlanning(spec, captureLocalPlanning(spec)) : committedCompletionIdentity(spec);
    } catch {
      // Preserve the process output even when the resulting planning cannot be captured.
    }
    writeOnce(path.join(journal, 'phase-completion-observation.json'), {
      claim: hash(claim), origin: 'native', before, after, process,
    });
  });
  const observed = readReceipt(path.join(journal, 'phase-completion-observation.json'));
  requireProof(observed?.after && result.has_warnings === false && result.verification_stale_check_indeterminate === false &&
    String(result.next_phase) === dependentPhase && !result.milestone_conflict, 'Native phase completion did not settle cleanly');
  requireProof(observed.after === (local ? captureLocalPlanning(spec).id : committedCompletionIdentity(spec)),
    'Native completion planning changed after capture');
  settleCompletion(spec, claim, input);
  return result;
}

const completionSyntaxLine = '- `' + completionSyntaxCommand + '`: passed.';

function compareCompletionPlanning(spec, before, live, reconstructed) {
  for (const after of [live, reconstructed]) {
    requireProof(after.source === before.source && after.tree === before.tree, 'Completion changed the candidate');
    planningChange(before, after, spec.completionPaths);
    verifyLocalRequirementsCompletion(spec, before, after);
  }
  // Compare every byte apart from the two generated timestamp values. In
  // particular, the owner decisions, next-phase command and audit bytes match.
  const stamp = '20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z';
  const normalise = ({ name, bytes }) => {
    const body = Buffer.from(bytes, 'base64');
    const field = name === 'STATE.md' ? 'last_updated: "' : name === 'state.json' ? '  "updated_at": "' : null;
    if (!field) return digest(body);
    const re = new RegExp('^' + field + '(' + stamp + ')"$', 'gm');
    const text = body.toString('utf8');
    const matches = [...text.matchAll(re)];
    requireProof(Buffer.from(text).equals(body) && matches.length === 1 &&
      Number.isFinite(Date.parse(matches[0][1])) && new Date(matches[0][1]).toISOString() === matches[0][1],
    'Ambiguous native completion timestamp');
    return digest(text.replace(re, field + '<generated>"'));
  };
  requireProof(hash(live.files.map((file) => [file.name, normalise(file)])) ===
    hash(reconstructed.files.map((file) => [file.name, normalise(file)])),
  'Retained completion planning differs from the native reconstruction');
}

function reconstructCompletion(spec, claim, input, file) {
  const scratch = fs.mkdtempSync(path.join(spec.journal, 'completion-reconstruction-'));
  try {
    const copy = path.join(scratch, 'candidate');
    git(scratch, 'clone', '--quiet', '--no-local', '--no-tags', '--single-branch', '--', spec.source, copy);
    git(copy, 'remote', 'remove', 'origin');
    restorePlanning(copy, input.snapshot.files);
    requireProof(captureLocalPlanning(spec, copy).id === input.id, 'Reconstruction input snapshot differs');
    captureGsdCompletion(copy, spec.phase, (process) => {
      let after = null;
      try {
        after = storeLocalPlanning(spec, captureLocalPlanning(spec, copy));
      } catch {
        // The raw reconstructed process outcome is retained even on failure.
      }
      writeOnce(file, { origin: 'reconstruction-original-output-unavailable', claim: hash(claim),
        before: input.id, after, process });
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function reconcileAuditedCompletion(enrollment) {
  const { spec } = enrollment;
  const { source, journal, phase, dependentPhase } = spec;
  const candidate = sourceDiskProof(source, true, 'HEAD');
  const tree = gitText(source, 'rev-parse', 'HEAD^{tree}');
  const claim = readReceipt(path.join(journal, 'phase-completion-dispatch.json'));
  requireProof(localPlanning(spec) && spec.phaseAuditTransport === 'native-gsd' &&
    hash(spec.changed) === hash([completionSyntaxPath]) &&
    gitText(source, 'rev-list', '--parents', spec.base + '..' + candidate) === candidate + ' ' + spec.base &&
    hash(changedBetween(source, spec.base, candidate)) === hash(spec.changed) &&
    diskProof(spec.target, 'HEAD') === spec.base &&
    claim?.candidate === candidate && claim.phase === phase && claim.policy === hash(spec) &&
    !readReceipt(path.join(journal, 'phase-completion-observation.json')),
  'No eligible retained R07 completion claim');
  const input = { id: claim.planning, snapshot: readLocalPlanning(spec, claim.planning, candidate) };
  const summary = planningBlob(input.snapshot, spec.summary).toString('utf8');
  requireProof(summary.split('\n').filter((line) => line === completionSyntaxLine).length === 1 &&
    summary.split(completionSyntaxCommand).length === 2, 'Missing or ambiguous approved syntax-check summary line');
  const receipts = completionAudits(spec, candidate, input);
  const checks = () => Object.values(projectChecks(spec, { candidate, tree, planning: receipts[0].inputPlanning }))
    .map(({ receipt }) => hash(receipt));
  const verifiedChecks = checks();
  requireProof(receipts.every((entry, index) => entry.before === candidate && entry.after === candidate &&
    entry.inputTree === tree && entry.outputTree === tree &&
    (!index || entry.inputPlanning === receipts[index - 1].outputPlanning)),
  'Reconciliation audit lineage differs');
  const live = captureLocalPlanning(spec);
  const file = path.join(journal, 'phase-completion-reconstruction.json');
  if (!readReceipt(file)) reconstructCompletion(spec, claim, input, file);
  const reconstruction = readReceipt(file);
  const child = reconstruction?.process;
  requireProof(reconstruction?.origin === 'reconstruction-original-output-unavailable' &&
    reconstruction.claim === hash(claim) && reconstruction.before === input.id && reconstruction.after &&
    child?.exitCode === 0 && child.signal === null && child.error === null &&
    child.stdout?.complete && child.stderr?.complete, 'Native completion reconstruction did not finish successfully');
  const invocation = child.invocation;
  requireProof(typeof invocation?.cwd === 'string' && path.dirname(path.dirname(invocation.cwd)) === journal &&
    /^completion-reconstruction-[a-zA-Z0-9]+$/.test(path.basename(path.dirname(invocation.cwd))) &&
    path.basename(invocation.cwd) === 'candidate' && invocation.executable === process.execPath &&
    typeof invocation.coreEntry === 'string' && /^[a-f0-9]{64}$/.test(invocation.coreEntry) &&
    Array.isArray(invocation.args) && path.basename(invocation.args[0] ?? '') === 'gsd-tools.cjs' &&
    hash(invocation.args.slice(1)) === hash(['query', 'phase.complete', phase, '--project-dir', invocation.cwd]) &&
    Buffer.from(child.stdout.base64, 'base64').length === child.stdout.size &&
    Buffer.from(child.stderr.base64, 'base64').length === child.stderr.size,
  'Reconstructed native completion invocation differs');
  const diagnostic = Buffer.from(child.stderr.base64, 'base64').toString('utf8').trim();
  requireProof(!diagnostic || diagnostic === 'gsd-tools: warning: ' +
    path.join(process.env.HOME, '.gsd/defaults.json') +
    ' sets model_profile, resolve_model_ids, runtime, model_profile_overrides but a project config takes precedence here — those global keys are ignored for model resolution. (#3532)',
  'Unexpected native completion diagnostic');
  const output = JSON.parse(Buffer.from(child.stdout.base64, 'base64'));
  const warning = path.basename(spec.summary) + ': references 1 file(s) not on disk: ' + completionSyntaxCommand;
  requireProof(String(output.completed_phase) === phase && output.plans_executed === '1/1' &&
    output.has_warnings === true && hash(output.warnings) === hash([warning]) &&
    hash(output.preservation_warnings) === hash([]) && output.milestone_conflict === null &&
    output.verification_stale_check_indeterminate === false && String(output.next_phase) === dependentPhase &&
    output.roadmap_updated === true && output.requirements_updated === true && output.state_updated === true &&
    output.is_last_phase === false && output.auto_pruned === false,
  'Unexpected native completion warning or result');
  compareCompletionPlanning(spec, input.snapshot, live.snapshot,
    readLocalPlanning(spec, reconstruction.after, candidate));
  const state = readGsdState(source);
  requireProof(state.phases.find(({ id }) => id === phase)?.complete && state.nextPhase === dependentPhase &&
    !state.phases.find(({ id }) => id === dependentPhase)?.roadmapComplete, 'Retained native phase state differs');
  const resultPath = path.join(journal, 'phase-completion-reconciliation.json');
  const existing = readReceipt(resultPath);
  const syntaxInput = digest(git(source, 'show', candidate + ':' + completionSyntaxPath));
  const syntax = existing?.syntax ?? checkCompletionSyntax(enrollment, syntaxInput);
  requireProof(syntax.input === syntaxInput && syntax.toolchain === spec.projectVerification.toolchain &&
    syntax.exitCode === 0 && syntax.reaped && !syntax.timedOut && syntax.elapsedMs <= 10000 &&
    syntax.signal === null && !syntax.stdout && !syntax.stderr, 'Approved fixed syntax check did not pass');
  requireProof(captureLocalPlanning(spec).id === live.id && sourceDiskProof(source, true, 'HEAD') === candidate &&
    readAcceptedRef(spec.target) === spec.base && hash(checks()) === hash(verifiedChecks),
  'Completion inputs changed during reconciliation');
  const reconciliation = { claim: hash(claim), candidate, tree, input: input.id, output: live.id,
    reconstruction: hash(reconstruction), audits: receipts.map(hash), verification: verifiedChecks, warning, syntax };
  writeOnce(resultPath, reconciliation);
  return settleCompletion(spec, claim, input, reconciliation);
}

function verifyCompletionReconciliation(spec, completion, claim, audits, verification) {
  if (completion.reconciliation === undefined) return;
  const record = readReceipt(path.join(spec.journal, 'phase-completion-reconciliation.json'));
  const reconstruction = readReceipt(path.join(spec.journal, 'phase-completion-reconstruction.json'));
  requireProof(record && reconstruction && hash(record) === completion.reconciliation &&
    record.claim === hash(claim) && record.candidate === completion.candidate && record.output === completion.outputPlanning &&
    record.reconstruction === hash(reconstruction) && hash(record.audits) === hash(audits.map(hash)) &&
    verification?.local?.receipt && verification.audit?.receipt &&
    hash(record.verification) === hash([hash(verification.local.receipt), hash(verification.audit.receipt)]),
  'Reconciled native completion evidence changed');
}

function requirePhaseAudits(spec, tip, execution) {
  if (spec.phaseAudit === undefined) return [];
  phaseAuditPolicy(spec);
  const { source, completionPaths } = spec;
  const local = localPlanning(spec);
  const planning = local ? captureLocalPlanning(spec) : null;
  const evidence = steps.map((step, index) => {
    const entry = loadStep(spec, step);
    requireProof(entry.kind === (spec.phaseAuditTransport ?? 'offline-synthetic') &&
      (execution.kind !== 'native-codex' || entry.kind === 'native-gsd') &&
      entry.inputTree === gitText(source, 'rev-parse', entry.before + '^{tree}') &&
      entry.outputTree === gitText(source, 'rev-parse', entry.after + '^{tree}') &&
      entry.blob === reportProof(spec, step, tip, undefined, planning?.snapshot), 'Phase audit provenance or report changed');
    if (index > 0) {
      const previous = loadStep(spec, steps[index - 1]);
      requireProof(entry.before === previous.after && (!local || entry.inputPlanning === previous.outputPlanning),
        'Discontinuous phase audit evidence');
    }
    return entry;
  });
  const completion = readReceipt(path.join(spec.journal, 'phase-completion-result.json'));
  const completionClaim = readReceipt(path.join(spec.journal, 'phase-completion-dispatch.json'));
  requireProof(completion && completionClaim?.policy === hash(spec) && completion.claim === hash(completionClaim) &&
    completion.candidate === evidence.at(-1).after && completionClaim.candidate === completion.candidate &&
    completionPaths.every((file) => completion.files?.[file] === digest(local ?
      planningBlob(planning.snapshot, file) : git(source, 'show', tip + ':' + file))),
  'Missing or changed exact native completion evidence');
  if (local) {
    requireProof(completionClaim.planning === evidence.at(-1).outputPlanning && completion.outputPlanning === planning.id &&
      completion.candidate === tip, 'Local completion snapshot or source changed');
    const beforeCompletion = readLocalPlanning(spec, completionClaim.planning, tip);
    const completedPlanning = readLocalPlanning(spec, completion.outputPlanning, tip);
    planningChange(beforeCompletion, completedPlanning, completionPaths);
    verifyLocalRequirementsCompletion(spec, beforeCompletion, completedPlanning);
    requireProof(captureLocalPlanning(spec).id === planning.id, 'Private planning changed during verification');
    return evidence;
  }
  requireProof(changedBetween(source, evidence.at(-1).after, tip).every((file) => completionPaths.includes(file)) &&
    changedBetween(source, evidence[0].before, tip).every((file) =>
      completionPaths.includes(file) || steps.some((step) => reportName(spec, step) === file)),
  'Phase tree changed after native verification');
  return evidence;
}

function verifyRestoredAudits(spec, checkout, tip, planning, expected) {
  const restored = { ...spec, source: checkout };
  const anchor = readReceipt(path.join(spec.journal, 'phase-approval.json'));
  requireProof(anchor?.policy === hash(spec), 'Missing private planning approval');
  const initial = readLocalPlanning(spec, anchor.planning, spec.base, checkout);
  const workflow = JSON.parse(planningBlob(initial, '.planning/config.json')).workflow;
  const approvedPolicy = { asvsLevel: workflow.security_asvs_level, blockOn: workflow.security_block_on };
  const chain = steps.map((step) => {
    const { claim, entry } = readStep(spec, step);
    const input = readLocalPlanning(spec, claim.planning, tip, checkout);
    const output = readLocalPlanning(spec, entry.outputPlanning, tip, checkout);
    planningChange(input, output, [reportName(spec, step)]);
    requireProof(entry.before === tip && entry.after === tip && entry.inputPlanning === claim.planning &&
      entry.inputTree === planning.tree && entry.outputTree === planning.tree &&
      entry.blob === reportProof(restored, step, tip, approvedPolicy, planning), 'Restored phase audit evidence changed');
    return entry;
  });
  requireProof(hash(chain.map(hash)) === hash(expected) &&
    chain.slice(1).every((entry, index) => entry.inputPlanning === chain[index].outputPlanning),
  'Restored phase receipt set changed');
  return chain;
}

module.exports = { reconcileAuditedCompletion, verifyCompletionReconciliation, verifyRestoredAudits, inspectSecuritySuccessor, recordSecuritySuccessor, runSecuritySuccessor, invalidateSecurityAudit, completeAuditedPhase, diskProof, sourceDiskProof, phaseAuditPolicy, runAuditedStep, requirePhaseAudits, recoverNyquist };
