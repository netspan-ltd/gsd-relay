'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { digest, hash, idPattern, phasePattern, requireProof, inspectWave, validateWaveResult } = require('./review-wave.js');

const markerName = '.planning/relay-review-prototype.json';
const prototypeRef = 'refs/heads/relay-review-prototype';
const cyclesAllowed = 3;
const id = () => randomBytes(16).toString('hex');
const isId = (value) => typeof value === 'string' && idPattern.test(value);
const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isOid = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const runtimes = ['codex', 'claude'];
const maxJson = 512 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function markerPresent(root) {
  // lstat also catches a broken link and access errors fail closed in the caller.
  return !!fs.lstatSync(path.join(root, markerName), { throwIfNoEntry: false });
}

function isPrototypeCheckout(root) {
  if (markerPresent(root)) return true;
  const metadata = path.join(root, '.git');
  if (!fs.lstatSync(metadata, { throwIfNoEntry: false })?.isDirectory()) return false;
  if (fs.lstatSync(path.join(metadata, 'relay-project-review.json'), { throwIfNoEntry: false })) return true;
  const headFile = path.join(metadata, 'HEAD');
  const stat = fs.lstatSync(headFile, { throwIfNoEntry: false });
  return !!stat?.isFile() && stat.size <= 128 && fs.readFileSync(headFile, 'utf8').trim() === 'ref: ' + prototypeRef;
}

function shape(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function scopePath(value) {
  return typeof value === 'string' && value.length <= 240 &&
    value.split('/').every((part) => /^[A-Za-z0-9_. -]+$/.test(part) && !['.', '..'].includes(part)) &&
    !/^(?:\.git|\.planning|\.gsd)(?:\/|$)/i.test(value);
}

function distinct(values, check, max = 64) {
  return Array.isArray(values) && values.length > 0 && values.length <= max &&
    values.every(check) && new Set(values).size === values.length;
}

function actorMatches(actor, runtime) {
  return shape(actor, ['actor', 'session', 'runtime', 'model', 'effort']) &&
    ['actor', 'session', 'model', 'effort'].every((key) => isId(actor[key])) && actor.runtime === runtime;
}

function git(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.filemode=true', ...args], {
    cwd: root, env, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  requireProof(!result.error && result.status === 0, 'Git proof failed');
  return result.stdout;
}

const gitText = (root, ...args) => utf8.decode(git(root, ...args)).trimEnd();
const head = (root) => gitText(root, 'rev-parse', 'HEAD');

function verifySourceFiles(root, { trackedPlanning = false } = {}) {
  // The small offline fixture cannot depend on Git's stat cache, filters or mode configuration.
  const tree = utf8.decode(git(root, 'ls-tree', '-r', '-z', 'HEAD')).split('\0');
  requireProof(tree.pop() === '' && tree.length <= 512, 'Prototype source tree exceeds supported bounds');
  let bytes = 0;
  for (const entry of tree) {
    const separator = entry.indexOf('\t');
    const [mode, type, object] = entry.slice(0, separator).split(' ');
    const name = entry.slice(separator + 1);
    requireProof(separator > 0 && (scopePath(name) ||
      (trackedPlanning && name.startsWith('.planning/') && scopePath(name.slice('.planning/'.length)))) && type === 'blob' && isOid(object) &&
      ['100644', '100755'].includes(mode), 'Unsupported prototype source entry');
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    bytes += stat.size;
    requireProof(stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file &&
      (stat.mode & 0o100 ? '100755' : '100644') === mode &&
      stat.size <= 4 * 1024 * 1024 && bytes <= 32 * 1024 * 1024,
    'Checkout files or executable modes differ from the supported source tree');
    const source = fs.readFileSync(file);
    const observed = createHash(object.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + source.length + '\0').update(source).digest('hex');
    requireProof(observed === object, 'Checkout bytes differ from the reviewed Git tree');
  }
}

function standalone(root) {
  const metadata = path.join(root, '.git');
  requireProof(fs.lstatSync(metadata, { throwIfNoEntry: false })?.isDirectory() &&
    gitText(root, 'rev-parse', '--show-toplevel') === root &&
    gitText(root, 'rev-parse', '--absolute-git-dir') === metadata &&
    gitText(root, 'rev-parse', '--path-format=absolute', '--git-common-dir') === metadata &&
    gitText(root, 'symbolic-ref', 'HEAD') === prototypeRef &&
    gitText(root, 'remote') === '' &&
    gitText(root, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length === 1 &&
    !['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'shallow'].some((file) =>
      fs.lstatSync(path.join(metadata, file), { throwIfNoEntry: false })),
  'An isolated, standalone, remote-free prototype branch is required');
  const indexed = utf8.decode(git(root, 'ls-files', '-v', '-z')).split('\0');
  requireProof(indexed.pop() === '' && indexed.every((entry) => entry.startsWith('H ')),
    'Prototype index has hidden or unsupported entries');
  requireProof(git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all').length === 0, 'Prototype checkout has uncommitted work');
  requireProof(gitText(root, 'ls-files', '--', '.planning', '.gsd') === '' &&
    gitText(root, 'check-ignore', '--', '.planning/config.json', '.planning/ROADMAP.md', '.gsd/probe').split('\n').length === 3,
  'Prototype requires ignored local planning and runtime artifacts');
  verifySourceFiles(root);
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function privateDirectory(directory) {
  const real = fs.realpathSync(directory);
  const stat = fs.lstatSync(directory);
  requireProof(stat.isDirectory() && (stat.mode & 0o777) === 0o700 &&
    (process.getuid === undefined || stat.uid === process.getuid()), 'Prototype journal requires an operator-owned mode 0700 directory');
  return real;
}

function readJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    requireProof(stat.isFile() && stat.nlink === 1 && stat.size <= maxJson, 'Invalid prototype record');
    const buffer = Buffer.alloc(maxJson + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    requireProof(length <= maxJson, 'Prototype record exceeds size bound');
    return JSON.parse(utf8.decode(buffer.subarray(0, length)));
  } finally {
    fs.closeSync(fd);
  }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeNewFile(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWrite(directory, record) {
  const bytes = JSON.stringify({ record, checksum: hash(record) });
  requireProof(Buffer.byteLength(bytes) <= maxJson, 'Prototype journal exceeds size bound');
  const temp = path.join(directory, id() + '.tmp');
  writeNewFile(temp, bytes);
  fs.renameSync(temp, path.join(directory, 'journal.json'));
  syncDirectory(directory);
}

function lock(directory, task) {
  const lockPath = path.join(directory, 'lock');
  fs.mkdirSync(lockPath, { mode: 0o700 });
  try { return task(); } finally { fs.rmdirSync(lockPath); }
}

function load(directory) {
  const envelope = readJson(path.join(directory, 'journal.json'));
  requireProof(shape(envelope, ['record', 'checksum']) && isDigest(envelope.checksum) &&
    envelope.checksum === hash(envelope.record), 'Invalid prototype journal checksum');
  const { record } = envelope;
  requireProof(record?.schema === 1 && record.kind === 'offline-synthetic' && isId(record.unit) &&
    isOid(record.spec?.base) && isDigest(record.policy) && hash(record.spec) === record.policy &&
    Number.isInteger(record.cycles) && record.cycles >= 0 && record.cycles <= cyclesAllowed &&
    Array.isArray(record.history) && record.history.at(-1)?.state === record.state &&
    Array.isArray(record.rejected) && Array.isArray(record.authors) && Array.isArray(record.reviews) &&
    record.cycles === record.reviews.filter(({ verdict }) => verdict !== 'INCONCLUSIVE').length &&
    record.rejected.length === record.reviews.filter(({ verdict }) => verdict === 'CHANGES_REQUIRED').length &&
    ['READY', 'EXECUTING', 'TEST_PENDING', 'REVIEW_PENDING', 'OWNER_PENDING', 'REWORK_REQUIRED', 'BLOCKED', 'ACCEPTED'].includes(record.state),
  'Invalid prototype journal');
  const marker = readJson(path.join(record.root, markerName));
  requireProof(marker.schema === 1 && marker.unit === record.unit && marker.policy === record.policy &&
    marker.directory === directory, 'Missing or stale prototype enrollment');
  return record;
}

function persist(directory, record, state) {
  record.state = state;
  record.history.push({ state, at: Date.now() });
  atomicWrite(directory, record);
  return record;
}

function enroll(root, directory, spec) {
  requireProof(shape(spec, ['base', 'phase', 'wave', 'allowedPaths', 'requirements', 'check', 'implementationRuntime', 'reviewerRuntime', 'owner']) &&
    isOid(spec.base) && typeof spec.phase === 'string' && phasePattern.test(spec.phase) &&
    Number.isSafeInteger(spec.wave) && spec.wave > 0 &&
    distinct(spec.allowedPaths, scopePath) && distinct(spec.requirements, isId) &&
    shape(spec.check, ['id', 'recipeDigest']) && isId(spec.check.id) && isDigest(spec.check.recipeDigest) &&
    runtimes.includes(spec.implementationRuntime) && runtimes.includes(spec.reviewerRuntime) && isId(spec.owner), 'Invalid prototype policy');
  root = fs.realpathSync(root);
  directory = privateDirectory(directory);
  requireProof(!within(directory, root) && !within(root, directory), 'Journal must be outside the execution checkout');
  return lock(directory, () => {
    requireProof(fs.readdirSync(directory).length === 1 && !markerPresent(root), 'Prototype already enrolled');
    standalone(root);
    requireProof(head(root) === spec.base, 'Checkout does not match the approved base');
    const before = inspectWave(root, spec);
    requireProof(before.plans[before.selected].ready && !before.plans[before.selected].done && !before.files[before.summary],
      'Selected wave is not ready and incomplete');
    const requirements = fs.readFileSync(path.join(root, '.planning/REQUIREMENTS.md'), 'utf8');
    requireProof(spec.requirements.every((requirement) => requirements.includes('**' + requirement + '**')),
      'Required GSD requirement is missing');
    const unit = id();
    const policy = hash(spec);
    const marker = { schema: 1, unit, policy, directory };
    const markerFile = path.join(root, markerName);
    writeNewFile(markerFile, JSON.stringify(marker));
    syncDirectory(path.dirname(markerFile));
    return persist(directory, {
      schema: 1, kind: 'offline-synthetic', unit, root, policy, spec, before, cycles: 0,
      state: 'READY', history: [], rejected: [], authors: [], reviews: [], attempt: null, candidate: null, tests: null,
    }, 'READY');
  });
}

function candidate(record) {
  const { root, spec, before } = record;
  standalone(root);
  const after = inspectWave(root, spec);
  validateWaveResult(before, after);
  const tip = head(root);
  const tree = gitText(root, 'rev-parse', 'HEAD^{tree}');
  requireProof(isOid(tip) && isOid(tree) && tip !== spec.base, 'Missing candidate commits');
  const lines = gitText(root, 'rev-list', '--reverse', '--parents', spec.base + '..' + tip).split('\n');
  requireProof(lines.length <= 32, 'Too many provisional commits');
  const commits = [];
  let parent = spec.base;
  for (const line of lines) {
    const parts = line.split(' ');
    const [commit, previous] = parts;
    requireProof(parts.length === 2 && isOid(commit) && previous === parent, 'Candidate history is not linear on the approved base');
    const changes = utf8.decode(git(root, 'diff-tree', '--no-commit-id', '--raw', '--no-abbrev',
      '--no-renames', '-r', '-z', parent, commit)).split('\0');
    requireProof(changes.pop() === '' && changes.length > 0 && changes.length % 2 === 0, 'Invalid provisional change list');
    for (let offset = 0; offset < changes.length; offset += 2) {
      const [metadata, name] = changes.slice(offset, offset + 2);
      requireProof(/^:(000000|100644|100755) (000000|100644|100755) [0-9a-f]+ [0-9a-f]+ [ADM]$/.test(metadata),
        'Unsupported provisional change mode');
      requireProof(spec.allowedPaths.includes(name), 'Provisional commit exceeds reviewed scope');
    }
    commits.push(commit);
    parent = commit;
  }
  requireProof(parent === tip, 'Candidate head changed during inspection');
  requireProof(!record.rejected.some((entry) => entry.tree === tree || entry.commits.some((commit) => commits.includes(commit))),
    'Candidate retains a rejected tree or rejected history');
  const diff = digest(git(root, 'diff', '--binary', '--no-color', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', spec.base, tip));
  requireProof(head(root) === tip, 'Candidate head changed during inspection');
  const manifest = { unit: record.unit, policy: record.policy, base: spec.base, tip, tree, diff, commits, planning: hash(after),
    requirements: before.files['REQUIREMENTS.md'] };
  return { ...manifest, snapshot: hash(manifest) };
}

function requireCurrent(record) {
  requireProof(record.candidate?.snapshot === candidate(record).snapshot, 'Snapshot or evidence is stale');
}

async function execute(directory, author, transport) {
  directory = privateDirectory(directory);
  requireProof(typeof transport === 'function', 'Explicit offline fixture transport required');
  const record = lock(directory, () => {
    const state = load(directory);
    requireProof(['READY', 'REWORK_REQUIRED'].includes(state.state) && state.cycles < cyclesAllowed &&
      actorMatches(author, state.spec.implementationRuntime) && author.actor !== state.spec.owner &&
      !state.authors.some((entry) => entry.session === author.session) &&
      !state.reviews.some(({ reviewer }) => reviewer.actor === author.actor || reviewer.session === author.session),
    'Invalid or ineligible implementation attempt');
    standalone(state.root);
    requireProof(head(state.root) === state.spec.base && hash(inspectWave(state.root, state.spec)) === hash(state.before),
      'Restore the approved base and exact planning inputs before dispatch');
    state.authors.push(author);
    state.attempt = { id: id(), pid: process.pid };
    state.candidate = null;
    state.tests = null;
    return persist(directory, state, 'EXECUTING');
  });
  let result;
  try {
    result = await transport(Object.freeze({
      kind: 'offline-synthetic', root: record.root, phase: record.spec.phase, wave: record.spec.wave, attempt: record.attempt.id,
      command: 'execute-phase', args: Object.freeze([record.spec.phase, '--wave', String(record.spec.wave)]),
    }));
  } catch {
    blockAttempt(directory, record.attempt.id, 'transport-error');
    throw new Error('Offline transport failed');
  }
  if (!shape(result, ['kind', 'settled', 'exitCode']) || result.kind !== 'offline-synthetic' ||
      result.settled !== true || result.exitCode !== 0) {
    blockAttempt(directory, record.attempt.id, 'transport-incomplete');
    throw new Error('Offline transport did not prove completion');
  }
  try {
    return lock(directory, () => completeAttempt(directory, record.attempt.id));
  } catch (error) {
    blockAttempt(directory, record.attempt.id, 'unproven-wave-result');
    throw error;
  }
}

function blockAttempt(directory, attempt, failure) {
  lock(directory, () => {
    const record = load(directory);
    if (record.state !== 'EXECUTING' || record.attempt?.id !== attempt) return;
    record.attempt.failure = failure;
    persist(directory, record, 'BLOCKED');
  });
}

function completeAttempt(directory, attempt) {
  const record = load(directory);
  requireProof(record.state === 'EXECUTING' && record.attempt?.id === attempt, 'No matching execution attempt');
  record.candidate = candidate(record);
  return persist(directory, record, 'TEST_PENDING');
}

function recover(directory) {
  directory = privateDirectory(directory);
  return lock(directory, () => {
    const record = load(directory);
    requireProof(record.state === 'EXECUTING' && Number.isSafeInteger(record.attempt?.pid) &&
      record.attempt.pid > 0, 'No recoverable execution attempt');
    let exited = false;
    try { process.kill(record.attempt.pid, 0); } catch (error) { exited = error.code === 'ESRCH'; }
    requireProof(exited, 'Execution ownership is still live or unknown');
    return completeAttempt(directory, record.attempt.id);
  });
}

function recordTests(directory, result) {
  directory = privateDirectory(directory);
  return lock(directory, () => {
    const record = load(directory);
    requireProof(record.state === 'TEST_PENDING', 'Tests are not pending');
    requireCurrent(record);
    requireProof(shape(result, ['schema', 'kind', 'snapshot', 'check', 'recipeDigest', 'exitCode', 'output']) &&
      result.schema === 1 && result.kind === 'offline-synthetic' && result.snapshot === record.candidate.snapshot &&
      result.check === record.spec.check.id && result.recipeDigest === record.spec.check.recipeDigest &&
      result.exitCode === 0 && typeof result.output === 'string' && result.output.trim().length > 0 &&
      Buffer.byteLength(result.output) <= 64 * 1024, 'Invalid, failed, or stale test evidence');
    const { output, ...metadata } = result;
    const evidence = { ...metadata, outputDigest: digest(output) };
    record.tests = { ...evidence, id: hash(evidence) };
    return persist(directory, record, 'REVIEW_PENDING');
  });
}

function review(directory, receipt) {
  directory = privateDirectory(directory);
  return lock(directory, () => {
    const record = load(directory);
    requireProof(record.state === 'REVIEW_PENDING' && record.cycles < cyclesAllowed, 'Review is not pending');
    requireCurrent(record);
    requireProof(shape(receipt, ['schema', 'kind', 'id', 'snapshot', 'tests', 'reviewer', 'verdict', 'requirements', 'findings', 'resolutions']) &&
      receipt.schema === 1 && receipt.kind === 'offline-synthetic' && isId(receipt.id) && receipt.snapshot === record.candidate.snapshot &&
      receipt.tests === record.tests.id && actorMatches(receipt.reviewer, record.spec.reviewerRuntime) &&
      receipt.reviewer.actor !== record.spec.owner &&
      !record.authors.some(({ actor, session }) => actor === receipt.reviewer.actor || session === receipt.reviewer.session) &&
      !record.reviews.some((entry) => entry.id === receipt.id || entry.reviewer.session === receipt.reviewer.session) &&
      hash(receipt.requirements) === hash(record.spec.requirements) &&
      ['PASS', 'CHANGES_REQUIRED', 'INCONCLUSIVE'].includes(receipt.verdict) &&
      Array.isArray(receipt.findings) && receipt.findings.length <= 16 &&
      Array.isArray(receipt.resolutions) && receipt.resolutions.length <= 16, 'Invalid, replayed, or non-independent review receipt');
    const findingIds = receipt.findings.map((finding) => {
      requireProof(shape(finding, ['id', 'path', 'detail']) && isId(finding.id) &&
        record.spec.allowedPaths.includes(finding.path) && typeof finding.detail === 'string' &&
        finding.detail.trim().length > 0 && finding.detail.length <= 512, 'Invalid actionable finding');
      return finding.id;
    });
    const outstanding = record.rejected.at(-1)?.findings ?? [];
    requireProof(new Set(findingIds).size === findingIds.length &&
      receipt.resolutions.every((resolution) => shape(resolution, ['id', 'detail']) && outstanding.includes(resolution.id) &&
        typeof resolution.detail === 'string' && resolution.detail.trim().length > 0 && resolution.detail.length <= 512) &&
      new Set(receipt.resolutions.map(({ id }) => id)).size === receipt.resolutions.length &&
      (receipt.verdict !== 'PASS' || (findingIds.length === 0 && receipt.resolutions.length === outstanding.length)) &&
      (receipt.verdict !== 'CHANGES_REQUIRED' || findingIds.length > 0), 'Unresolved or malformed findings');
    requireProof(record.reviews.length < 12, 'Review transport evidence limit reached');
    record.reviews.push(receipt);
    if (receipt.verdict === 'INCONCLUSIVE') return persist(directory, record, 'REVIEW_PENDING');
    record.cycles++;
    if (receipt.verdict === 'PASS') return persist(directory, record, 'OWNER_PENDING');
    record.rejected.push({ tree: record.candidate.tree, commits: record.candidate.commits, findings: [...new Set([...outstanding
      .filter((finding) => !receipt.resolutions.some(({ id }) => id === finding)), ...findingIds])] });
    return persist(directory, record, record.cycles === cyclesAllowed ? 'BLOCKED' : 'REWORK_REQUIRED');
  });
}

function approve(directory, approval) {
  directory = privateDirectory(directory);
  return lock(directory, () => {
    const record = load(directory);
    requireProof(record.state === 'OWNER_PENDING', 'Owner approval is not pending');
    requireCurrent(record);
    const receipt = record.reviews.at(-1);
    requireProof(shape(approval, ['schema', 'kind', 'decision', 'owner', 'snapshot', 'receipt']) &&
      approval.schema === 1 && approval.kind === 'offline-synthetic' && approval.decision === 'approve' && approval.owner === record.spec.owner &&
      approval.snapshot === record.candidate.snapshot && approval.receipt === receipt.id && receipt.verdict === 'PASS',
    'Invalid owner approval');
    record.approval = approval;
    return persist(directory, record, 'ACCEPTED');
  });
}

function status(directory) {
  const record = load(privateDirectory(directory));
  if (record.state === 'ACCEPTED') requireCurrent(record);
  return record;
}

function verifiedCandidate(directory) {
  const record = load(privateDirectory(directory));
  requireProof(['REVIEW_PENDING', 'OWNER_PENDING', 'ACCEPTED'].includes(record.state), 'Verified review candidate is unavailable');
  requireCurrent(record);
  return record;
}

module.exports = { enroll, execute, recover, recordTests, review, approve, status, verifiedCandidate, verifySourceFiles, isPrototypeCheckout };
