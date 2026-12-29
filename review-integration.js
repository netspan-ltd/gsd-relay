'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { verifiedCandidate, verifySourceFiles } = require('./review-prototype.js');
const { inspectWave, digest, hash, requireProof } = require('./review-wave.js');
const { phaseKey, readEvaluationScope, readGsdState } = require('./gsd.js');
const { selectNextStep } = require('./orchestrator.js');

const acceptedRef = 'refs/relay-integration/accepted';
const maxRecordBytes = 6 * 1024 * 1024;
const text = new TextDecoder('utf-8', { fatal: true });
const localEnv = {
  PATH: process.env.PATH,
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: 'file',
};

function runGit(root, args, env) {
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  requireProof(!result.error && result.status === 0, 'Isolated Git operation failed: ' + args[0]);
  return result.stdout;
}

function git(root, ...args) {
  return runGit(root, args, localEnv);
}

function createAuditCommit(root, tree, parent, message, date) {
  const env = { ...localEnv,
    GIT_AUTHOR_NAME: 'Relay Audit', GIT_AUTHOR_EMAIL: 'relay-audit@example.invalid', GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: 'Relay Audit', GIT_COMMITTER_EMAIL: 'relay-audit@example.invalid', GIT_COMMITTER_DATE: date,
  };
  return text.decode(runGit(root, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', parent, '-m', message], env)).trimEnd();
}

const gitText = (root, ...args) => text.decode(git(root, ...args)).trimEnd();
const isOid = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function encloses(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function privateDir(directory) {
  const stat = fs.lstatSync(directory);
  requireProof(stat.isDirectory() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid?.(), 'A private local directory is required');
  return fs.realpathSync(directory);
}

function localRepository(directory) {
  const root = fs.realpathSync(directory);
  const metadata = path.join(root, '.git');
  requireProof(fs.lstatSync(metadata).isDirectory() &&
    gitText(root, 'rev-parse', '--show-toplevel') === root &&
    gitText(root, 'rev-parse', '--absolute-git-dir') === metadata &&
    gitText(root, 'rev-parse', '--path-format=absolute', '--git-common-dir') === metadata &&
    gitText(root, 'remote') === '' &&
    gitText(root, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length === 1 &&
    !['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'shallow'].some((name) =>
      fs.lstatSync(path.join(metadata, name), { throwIfNoEntry: false })),
  'A standalone, remote-free repository is required');
  return root;
}

function safeFile(name) {
  return typeof name === 'string' && name.length <= 240 && name.split('/').every((part) =>
    /^[A-Za-z0-9_. -]+$/.test(part) && !['.', '..'].includes(part)) && !/(^|\/)\.git(\/|$)/i.test(name);
}

function checkedBytes(root, name, expected) {
  requireProof(safeFile(name), 'Unsupported planning path');
  const file = path.join(root, '.planning', name);
  const stat = fs.lstatSync(file);
  requireProof(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024 && fs.realpathSync(file) === file, 'Unsafe planning artifact');
  const bytes = fs.readFileSync(file);
  requireProof(digest(bytes) === expected, 'Planning evidence changed');
  return bytes;
}

function planningSnapshot(record) {
  const wave = inspectWave(record.root, record.spec);
  requireProof(hash(wave) === record.candidate.planning, 'Planning evidence is stale');
  return { wave, files: capturePlanning(record.root, wave.files) };
}

function capturePlanning(root, manifest) {
  const files = [];
  let size = 0;
  for (const [name, sha] of Object.entries(manifest)) {
    const bytes = checkedBytes(root, name, sha);
    size += bytes.length;
    requireProof(size <= 3 * 1024 * 1024, 'Planning evidence is too large');
    files.push({ name, sha, bytes: bytes.toString('base64') });
  }
  return files;
}

function restorePlanning(checkout, files, afterFile = () => {}) {
  for (const { name, sha, bytes } of files) {
    const buffer = Buffer.from(bytes, 'base64');
    requireProof(safeFile(name) && digest(buffer) === sha, 'Invalid accepted planning artifact');
    const file = path.join(checkout, '.planning', name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, buffer, { flag: 'wx', mode: 0o600 });
    afterFile(name);
  }
}

function reviewPacket(directory, packetDir) {
  const record = verifiedCandidate(directory);
  requireProof(record.state === 'REVIEW_PENDING', 'Review is not pending');
  packetDir = privateDir(packetDir);
  requireProof(!encloses(record.root, packetDir) && !encloses(packetDir, record.root) &&
    !fs.readdirSync(packetDir).length, 'Review packet needs a private empty directory outside implementation');
  const { candidate } = record;
  const entries = text.decode(git(record.root, 'ls-tree', '-r', '-z', candidate.tree)).split('\0');
  requireProof(entries.pop() === '' && entries.length <= 512, 'Unsupported review tree');
  const checks = [];
  let size = 0;
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
    requireProof(match && isOid(match[2]) && safeFile(match[3]), 'Unsupported review tree entry');
    const [, mode, oid, name] = match;
    const blob = git(record.root, 'cat-file', 'blob', oid);
    size += blob.length;
    requireProof(blob.length <= 4 * 1024 * 1024 && size <= 32 * 1024 * 1024, 'Review packet exceeds size bound');
    const output = path.join(packetDir, 'source', name);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.writeFileSync(output, blob, { flag: 'wx', mode: mode === '100755' ? 0o500 : 0o400 });
    checks.push({ name, mode, oid, sha: digest(blob) });
  }
  const requirements = checkedBytes(record.root, 'REQUIREMENTS.md', candidate.requirements);
  const manifest = { schema: 1, kind: 'offline-synthetic', candidate, tests: record.tests.id, files: checks };
  fs.writeFileSync(path.join(packetDir, 'REQUIREMENTS.md'), requirements, { flag: 'wx', mode: 0o400 });
  fs.writeFileSync(path.join(packetDir, 'request.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o400 });
  requireProof(verifiedCandidate(directory).candidate.snapshot === candidate.snapshot, 'Review packet became stale');
  return manifest;
}

function acceptanceDecision(policy, { verdict, checksPassed, humanCheckpointPending, completedCycles, ownerApproved = false }) {
  requireProof(policy?.schema === 1 && ['automatic', 'owner'].includes(policy.afterPass) &&
    Number.isSafeInteger(policy.maxCycles) && policy.maxCycles > 0 &&
    Number.isSafeInteger(completedCycles) && completedCycles >= 0 && completedCycles <= policy.maxCycles &&
    ['PASS', 'CHANGES_REQUIRED', 'INCONCLUSIVE', 'PENDING'].includes(verdict) &&
    typeof checksPassed === 'boolean' && typeof humanCheckpointPending === 'boolean' && typeof ownerApproved === 'boolean',
  'Explicit acceptance policy and validated evidence are required');
  if ((verdict !== 'PASS' || !checksPassed) && completedCycles === policy.maxCycles) return 'ESCALATE';
  if (humanCheckpointPending) return 'HUMAN_CHECKPOINT';
  if (verdict !== 'PASS') return 'REVIEW_REQUIRED';
  if (!checksPassed || completedCycles === 0) return 'CHECKS_REQUIRED';
  if (policy.afterPass === 'owner' && !ownerApproved) return 'OWNER_PENDING';
  return 'ELIGIBLE';
}

function requireGsdEvidence(root, snapshot, selected, summary, gsdToolsPath) {
  const scope = readEvaluationScope(root, selected, { gsdToolsPath });
  const counted = scope.commits?.map(({ sha }) => sha).sort();
  requireProof(scope.status === 'resolved' && scope.unit?.planId === selected &&
    Array.isArray(counted) && hash(counted) === hash([...snapshot.commits].sort()),
  'Native GSD commit scope does not match approved history');
  const fields = text.decode(summary).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]?.split(/\r?\n/) ?? [];
  for (const [name, value] of Object.entries({
    plan_head_before: snapshot.base, plan_head_after: snapshot.tip, commits: String(snapshot.commits.length),
  })) {
    const selectedFields = fields.filter((line) => line.startsWith(name + ':'));
    requireProof(selectedFields.length === 1 && selectedFields[0] === name + ': ' + value, 'GSD summary commit evidence is inconsistent');
  }
}

function readReceipt(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  requireProof(stat.isFile() && stat.nlink <= 2 && stat.size <= maxRecordBytes, 'Unsafe promotion record');
  // A controller can die after publishing the link and before unlinking its private temporary path.
  if (stat.nlink === 2) {
    const dir = path.dirname(file);
    const pendingLink = fs.readdirSync(dir).some((name) => {
      if (!/^[0-9a-f-]{36}\.tmp$/.test(name)) return false;
      const peer = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      return peer?.isFile() && peer.dev === stat.dev && peer.ino === stat.ino;
    });
    requireProof(pendingLink, 'Unsafe promotion record link');
  }
  const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
  requireProof(envelope.checksum === hash(envelope.record), 'Invalid promotion record checksum');
  return envelope.record;
}

function writeOnce(file, record) {
  const dir = path.dirname(file);
  const temp = path.join(dir, randomUUID() + '.tmp');
  const bytes = JSON.stringify({ record, checksum: hash(record) });
  requireProof(Buffer.byteLength(bytes) <= maxRecordBytes, 'Promotion record exceeds size bound');
  const handle = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(handle, bytes); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  try {
    try { fs.linkSync(temp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { fs.unlinkSync(temp); }
  const directory = fs.openSync(dir, 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  requireProof(hash(readReceipt(file)) === hash(record), 'Conflicting promotion record');
}

function readAcceptedRef(target) {
  const reference = gitText(target, 'for-each-ref', '--format=%(refname)|%(objectname)|%(symref)', '--', acceptedRef);
  const [, sha] = reference.split('|');
  requireProof(isOid(sha) && reference === acceptedRef + '|' + sha + '|', 'A direct accepted ref is required');
  return sha;
}

function validateRetainedHistory(target, candidate) {
  requireProof(gitText(target, 'rev-parse', candidate.tip + '^{tree}') === candidate.tree &&
    hash(gitText(target, 'rev-list', '--reverse', '--parents', candidate.base + '..' + candidate.tip).split('\n')) ===
      hash(candidate.commits.map((commit, index) => commit + ' ' + (candidate.commits[index - 1] ?? candidate.base))) &&
    digest(git(target, 'diff', '--binary', '--no-color', '--full-index', '--no-ext-diff', '--no-textconv',
      '--no-renames', candidate.base, candidate.tip)) === candidate.diff, 'Accepted Git history or tree differs from the review');
}

function completePromotion(directory, intent) {
  const { target, candidate } = intent;
  validateRetainedHistory(target, candidate);
  requireProof(readAcceptedRef(target) === candidate.tip, 'Promoted ref changed before recording');
  const complete = { schema: 1, intent: hash(intent), tip: candidate.tip, tree: candidate.tree };
  writeOnce(path.join(directory, 'promotion-complete.json'), complete);
  return complete;
}

function promote(directory, target, { afterRef = () => {}, gsdToolsPath } = {}) {
  directory = privateDir(directory);
  target = localRepository(target);
  requireProof(!encloses(target, directory) && !encloses(directory, target), 'Promotion destination must be isolated');
  const intentPath = path.join(directory, 'promotion-intent.json');
  const previous = readReceipt(intentPath);
  const recorded = readReceipt(path.join(directory, 'promotion-complete.json'));
  const current = readAcceptedRef(target);
  if (previous) {
    requireProof(previous.target === target, 'Conflicting promotion destination');
    if (current === previous.candidate.tip) return completePromotion(directory, previous);
    requireProof(!recorded, 'Completed promotion evidence or ref changed');
  } else requireProof(!recorded, 'Missing promotion intent');

  const record = verifiedCandidate(directory);
  requireProof(record.state === 'ACCEPTED', 'Independent review and applicable owner approval are required');
  const { candidate } = record;
  requireProof(candidate.tip.length === 40 && gitText(target, 'rev-parse', '--show-object-format') === 'sha1',
    'Offline promotion supports SHA-1 Git repositories only');
  requireProof(!encloses(record.root, target) && !encloses(target, record.root), 'Promotion destination must be isolated');
  requireProof(current === candidate.base, 'Accepted base moved before promotion');
  const { wave, files } = planningSnapshot(record);
  const summary = Buffer.from(files.find(({ name }) => name === wave.summary).bytes, 'base64');
  requireGsdEvidence(record.root, candidate, wave.selected, summary, gsdToolsPath);
  const intent = { schema: 1, kind: 'offline-synthetic', target, candidate, phase: record.spec.phase, wave: record.spec.wave,
    review: record.reviews.at(-1).id, tests: record.tests.id, selected: wave.selected, summary: wave.summary, files };
  writeOnce(intentPath, intent);
  git(target, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--', record.root, candidate.tip);
  validateRetainedHistory(target, candidate);
  requireProof(verifiedCandidate(directory).candidate.snapshot === candidate.snapshot, 'Approval changed before promotion');
  requireProof(readAcceptedRef(target) === candidate.base, 'Accepted base moved before promotion');
  git(target, 'update-ref', '--no-deref', acceptedRef, candidate.tip, candidate.base);
  afterRef();
  return completePromotion(directory, intent);
}

function resumePromoted(directory, checkout, { gsdToolsPath } = {}) {
  directory = privateDir(directory);
  checkout = privateDir(checkout);
  const intent = readReceipt(path.join(directory, 'promotion-intent.json'));
  const complete = readReceipt(path.join(directory, 'promotion-complete.json'));
  requireProof(intent && complete?.intent === hash(intent) && complete.tip === intent.candidate.tip &&
    complete.tree === intent.candidate.tree, 'A complete promotion receipt is required');
  const target = localRepository(intent.target);
  requireProof(!encloses(target, checkout) && !encloses(checkout, target) && !encloses(directory, checkout) &&
    !encloses(checkout, directory) && !fs.readdirSync(checkout).length, 'Resume needs an isolated empty checkout');
  requireProof(readAcceptedRef(target) === complete.tip, 'Promoted ref changed');
  git(checkout, 'init', '-q', '-b', 'relay-review-prototype');
  git(checkout, 'fetch', '--no-tags', '--no-auto-maintenance', '--', target, complete.tip);
  git(checkout, 'checkout', '-q', '-B', 'relay-review-prototype', complete.tip);
  validateRetainedHistory(checkout, intent.candidate);
  verifySourceFiles(checkout);
  restorePlanning(checkout, intent.files);
  requireGsdEvidence(checkout, intent.candidate, intent.selected,
    checkedBytes(checkout, intent.summary, intent.files.find(({ name }) => name === intent.summary).sha), gsdToolsPath);
  requireProof(hash(inspectWave(checkout, intent)) === intent.candidate.planning, 'Accepted GSD planning evidence changed');
  const state = readGsdState(checkout, { gsdToolsPath });
  const step = selectNextStep(state);
  requireProof(step.stage === 'execute' && phaseKey(step.phase) === phaseKey(intent.phase) && step.wave > intent.wave, 'GSD did not select the dependent wave');
  return { state, step, dispatch: 'disabled' };
}

module.exports = { acceptedRef, acceptanceDecision, reviewPacket, promote, resumePromoted,
  capturePlanning, restorePlanning, validateRetainedHistory, encloses,
  git, gitText, createAuditCommit, localRepository, privateDir, readAcceptedRef, readReceipt, writeOnce };
