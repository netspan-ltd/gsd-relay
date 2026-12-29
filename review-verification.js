'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, gitText, readReceipt, writeOnce } = require('./review-integration.js');
const { hash, digest, requireProof } = require('./review-wave.js');

const mode = 'public-pnpm-v1';
const auditMaxAgeMs = 24 * 60 * 60 * 1000;
const registry = 'https://registry.npmjs.org/';
const files = { local: 'project-local-verification', audit: 'project-registry-audit' };
const oid = /^[a-f0-9]{40}$/;
const sha = /^[a-f0-9]{64}$/;
const entryPath = /^scripts\/[a-zA-Z0-9_-]+\.mjs$/;
const dependencyPath = /(?:^|\/)(?:package\.json|\.npmrc|pnpm-workspace\.yaml|pnpm-lock\.yaml|toolchain\.lock\.json|\.nvmrc|\.?pnpmfile\.[cm]?js)$/;
const operationInput = (name) => dependencyPath.test(name) || name.startsWith('scripts/');

function verificationPolicy(spec) {
  const policy = spec.projectVerification;
  requireProof(policy?.mode === mode && typeof policy.localEntry === 'string' && entryPath.test(policy.localEntry) &&
    Object.keys(policy).length === 5 &&
    [policy.toolchain, policy.store, policy.metadata].every((value) => typeof value === 'string' && sha.test(value)) &&
    spec.reviewMode === 'claude-structured-v1' && spec.planningMode === 'local' &&
    spec.phaseAudit === true, 'Unsupported project verification policy');
  return policy;
}

function verificationInputs(spec, coordinates, root) {
  const policy = verificationPolicy(spec);
  const { candidate, tree, planning } = coordinates;
  requireProof(oid.test(candidate) && oid.test(tree) && sha.test(planning) &&
    gitText(root, 'rev-parse', candidate + '^{tree}') === tree, 'Invalid verification coordinates');
  function tracked(revision) {
    return git(root, 'ls-tree', '-r', '-z', revision).toString('utf8').split('\0').flatMap(entry => {
      const tab = entry.indexOf('\t');
      const file = entry.slice(tab + 1);
      if (tab === -1 || !operationInput(file)) return [];
      requireProof(/^100(?:644|755) blob [a-f0-9]{40}$/.test(entry.slice(0, tab)),
        'Project verification input is not a regular tracked blob: ' + file);
      return [file];
    }).sort();
  }
  const paths = tracked(candidate);
  requireProof(paths.includes(policy.localEntry) && paths.includes('pnpm-lock.yaml') &&
    paths.includes('package.json') && paths.includes('pnpm-workspace.yaml') &&
    hash(paths) === hash(tracked(spec.base)), 'Project verification inputs changed');
  const blobs = Object.fromEntries(paths.map((name) => {
    const baseline = git(root, 'show', spec.base + ':' + name);
    const current = git(root, 'show', candidate + ':' + name);
    // First profile deliberately covers an already reviewed public dependency graph.
    requireProof(current.equals(baseline), 'Project verification input changed: ' + name);
    return [name, digest(current)];
  }));
  return { ...coordinates, policy: hash(spec), toolchain: policy.toolchain, store: policy.store, metadata: policy.metadata, blobs };
}

function auditEvidence(stdout) {
  let data;
  try { data = JSON.parse(stdout); } catch { return null; }
  const { vulnerabilities, totalDependencies } = data?.metadata ?? {};
  const names = ['info', 'low', 'moderate', 'high', 'critical'];
  return data && !data.error && data.advisories && !Array.isArray(data.advisories) &&
    typeof data.advisories === 'object' &&
    Object.values(data.advisories).every((advisory) => advisory && names.slice(0, 3).includes(advisory.severity)) &&
    Number.isSafeInteger(totalDependencies) && totalDependencies > 0 && vulnerabilities &&
    names.every((name) => Number.isSafeInteger(vulnerabilities[name]) && vulnerabilities[name] >= 0) &&
    vulnerabilities.high === 0 && vulnerabilities.critical === 0 ? { totalDependencies, vulnerabilities } : null;
}

function proveResult(kind, claim, result, clock) {
  requireProof(result && result.claim === hash(claim) && result.toolchain === claim.inputs.toolchain &&
    result.exitCode === 0 && result.reaped === true && result.signal === null && result.timedOut === false &&
    Number.isSafeInteger(result.finishedAt) && result.finishedAt >= claim.startedAt && result.finishedAt <= clock &&
    Number.isSafeInteger(result.elapsedMs) && result.elapsedMs >= 0 && result.elapsedMs <= claim.deadlineMs &&
    typeof result.stdout === 'string' && Buffer.byteLength(result.stdout) <= 262144 &&
    typeof result.stderr === 'string' && Buffer.byteLength(result.stderr) <= 262144,
  'Missing, failed or mismatched ' + kind + ' verification result');
  if (kind === 'audit') {
    requireProof(auditEvidence(result.stdout) && clock - result.finishedAt <= auditMaxAgeMs, 'Registry audit failed, is unavailable or stale');
  } else {
    const provision = result.provision;
    const child = provision?.execution;
    requireProof(provision && provision.store === claim.inputs.store && provision.metadata === claim.inputs.metadata &&
      ['store', 'metadata', 'installed', 'workspaceState']
      .every((key) => typeof provision[key] === 'string' && sha.test(provision[key])) &&
      child?.exitCode === 0 && child.reaped === true && child.signal === null && child.timedOut === false &&
      Number.isSafeInteger(child.elapsedMs) && child.elapsedMs >= 0 && child.elapsedMs <= result.elapsedMs &&
      Number.isSafeInteger(child.finishedAt) && child.finishedAt >= claim.startedAt && child.finishedAt <= result.finishedAt,
    'Local verification requires successful frozen provisioning evidence');
  }
}

const operation = {
  local: { name: 'frozen-pnpm-node-verification', deadlineMs: 300000 },
  audit: { name: 'pnpm-audit-high', registry, deadlineMs: 30000 },
};
const journalFile = (spec, kind, suffix) => path.join(spec.journal, files[kind] + suffix + '.json');

async function settleProjectCheck(spec, coordinates, kind, run) {
  requireProof(Object.hasOwn(operation, kind), 'Unknown project verification operation');
  const claimFile = journalFile(spec, kind, '-dispatch');
  requireProof(!readReceipt(claimFile), 'Project verification already reserved; reconcile retained evidence');
  const claim = { ...operation[kind], startedAt: Date.now(), inputs: verificationInputs(spec, coordinates, spec.source) };
  // Include per-reservation entropy so two hosts cannot obtain the same claim.
  claim.id = require('node:crypto').randomUUID();
  writeOnce(claimFile, claim);
  const result = await run(claim);
  writeOnce(journalFile(spec, kind, '-observation'), result);
  proveResult(kind, claim, result, Date.now());
  const receipt = { claim: hash(claim), observation: hash(result) };
  writeOnce(journalFile(spec, kind, '-result'), receipt);
  return receipt;
}

function projectChecks(spec, coordinates, { root = spec.source, clock = Date.now() } = {}) {
  const expected = verificationInputs(spec, coordinates, root);
  return Object.fromEntries(Object.entries(operation).map(([kind, op]) => {
    const claim = readReceipt(journalFile(spec, kind, '-dispatch'));
    const result = readReceipt(journalFile(spec, kind, '-observation'));
    const receipt = readReceipt(journalFile(spec, kind, '-result'));
    requireProof(claim && receipt && result && hash(claim.inputs) === hash(expected) &&
      Object.entries(op).every(([key, value]) => claim[key] === value) &&
      receipt.claim === hash(claim) && receipt.observation === hash(result),
    'Missing or stale ' + kind + ' verification receipt');
    proveResult(kind, claim, result, clock);
    return [kind, { claim, result, receipt }];
  }));
}

module.exports = { verificationPolicy, verificationInputs, settleProjectCheck, projectChecks, registry };
