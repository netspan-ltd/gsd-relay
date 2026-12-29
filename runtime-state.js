'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { auditReason } = require('./exit-diagnostics.js');

const OWNER_SCHEMA = 1;
const EXIT_SCHEMA = 1;
const SEED_SCHEMA = 1;
const runtimeDirectoryName = '.gsd';
const ownerDirectoryName = 'gsd-relay-owner';
const ownerFileName = 'owner.json';
const exitFileName = 'gsd-relay-last-exit.json';
const seedFileName = 'gsd-relay-seed-baseline.json';
const outcomes = new Map([[0, 'COMPLETE'], [3, 'NEEDS_HUMAN'], [4, 'QUOTA_EXHAUSTED'], [5, 'FAIL_SAFE']]);

function validPid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validToken(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function runtimePaths(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) throw new TypeError('repoRoot must be a path');
  const directory = path.join(path.resolve(repoRoot), runtimeDirectoryName);
  return {
    directory,
    ownerDirectory: path.join(directory, ownerDirectoryName),
    ownerFile: path.join(directory, ownerDirectoryName, ownerFileName),
    exitFile: path.join(directory, exitFileName),
    seedFile: path.join(directory, seedFileName),
  };
}

// Whether a repo-relative porcelain path (forward slashes) is one of the relay's OWN runtime files:
// the owner directory tree (including a retired `.stale-<token>` owner directory), the last-exit
// record, or the seed baseline. Scoped to those files only — not every path under `.gsd/` — so the
// novelty/boundary guard can tolerate the relay's own writes while still refusing genuine user work.
// Leaf names come from the same constants runtimePaths uses.
function isRelayRuntimePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.includes('\0')) return false;
  const parts = relativePath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  if (parts[0] !== runtimeDirectoryName) return false;
  if (parts.length < 2) return false;
  if (parts.length === 2) {
    // The exit/seed records and the `<leaf>.<hex>.tmp` temp file writeJsonAtomically leaves behind if
    // a crash lands between its write and rename.
    return [exitFileName, seedFileName].some((leaf) => parts[1] === leaf ||
      (parts[1].startsWith(`${leaf}.`) && parts[1].endsWith('.tmp') &&
        /^[a-f0-9]+$/.test(parts[1].slice(leaf.length + 1, -'.tmp'.length))));
  }
  const stalePrefix = `${ownerDirectoryName}.stale-`;
  const ownerTree = parts[1] === ownerDirectoryName ||
    (parts[1].startsWith(stalePrefix) && /^[a-f0-9]+$/.test(parts[1].slice(stalePrefix.length)));
  return parts.length >= 3 && ownerTree;
}

function ensureRuntimeDirectory(repoRoot) {
  const paths = runtimePaths(repoRoot);
  const existing = fs.lstatSync(paths.directory, { throwIfNoEntry: false });
  if (!existing) {
    try {
      fs.mkdirSync(paths.directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const verified = fs.lstatSync(paths.directory, { throwIfNoEntry: false });
  if (!verified || verified.isSymbolicLink() || !verified.isDirectory()) throw new Error('runtime directory is unsafe');
  return paths;
}

function readRegularJson(file, validate, { strict = false } = {}) {
  const status = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!status) return null;
  if (status.isFile() && !status.isSymbolicLink()) {
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      if (strict) throw new Error('Relay runtime record could not be read as JSON.');
    }
    if (validate(value)) return value;
  }
  if (strict) throw new Error('Relay runtime record is malformed or unsafe.');
  return null;
}

const stopCauses = new Set(['quota', 'cancelled', 'timeout', 'dirty-paths', 'safe-resume', 'permission-denied', 'verification-gap', 'cleanup-failure', 'manual-failure']);
function validCoordinates(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.phase === 'string' && /^[0-9]+(?:\.[0-9]+)*$/.test(value.phase) &&
    ['discuss', 'plan', 'execute', 'verify', 'autonomous'].includes(value.stage) &&
    ['claude', 'codex'].includes(value.runtime) && validTime(value.startedAt);
}
function validOwner(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && value.version === OWNER_SCHEMA &&
    validToken(value.token) && validPid(value.pid) && validTime(value.createdAt) && typeof value.reservation === 'boolean' &&
    (value.detaching === undefined || typeof value.detaching === 'boolean') &&
    (value.progress === undefined || validCoordinates(value.progress));
}

function isRunExitRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && value.version === EXIT_SCHEMA &&
    validTime(value.recordedAt) && validToken(value.token) && outcomes.has(value.exitCode) &&
    outcomes.get(value.exitCode) === value.outcome &&
    typeof value.restartEligible === 'boolean' && value.restartEligible === (value.exitCode === 4) &&
    (value.cause === undefined || (stopCauses.has(value.cause) && (value.cause === 'quota') === value.restartEligible)) &&
    (value.progress === undefined || validCoordinates(value.progress)) &&
    (value.cleanupFailed === undefined || (typeof value.cleanupFailed === 'boolean' && !(value.cleanupFailed && value.restartEligible))) &&
    (value.reason === undefined || (typeof value.reason === 'string' && value.reason.length > 0 &&
      value.reason === auditReason(value.reason)));
}

function writeJsonAtomically(file, value, randomBytes = crypto.randomBytes) {
  const temporary = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  const descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, file);
}

function inspectRunOwnership(repoRoot, { isProcessAlive = defaultProcessAlive } = {}) {
  let paths;
  try {
    paths = runtimePaths(repoRoot);
    const runtime = fs.lstatSync(paths.directory, { throwIfNoEntry: false });
    if (!runtime) return { owned: false, reason: 'unowned' };
    if (runtime.isSymbolicLink() || !runtime.isDirectory()) return { owned: false, reason: 'unsafe-runtime-directory' };
  } catch {
    return { owned: false, reason: 'unsafe-runtime-directory' };
  }
  const directory = fs.lstatSync(paths.ownerDirectory, { throwIfNoEntry: false });
  if (!directory) return { owned: false, reason: 'unowned' };
  if (directory.isSymbolicLink() || !directory.isDirectory()) return { owned: false, reason: 'invalid-owner' };
  const owner = readRegularJson(paths.ownerFile, validOwner);
  if (!owner) return { owned: false, reason: 'invalid-owner' };
  return { owned: true, live: isProcessAlive(owner.pid), owner };
}

function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function claimRunOwnership(repoRoot, {
  pid = process.pid,
  now = Date.now,
  randomBytes = crypto.randomBytes,
  isProcessAlive = defaultProcessAlive,
  quotaToken,
  detaching = false,
} = {}) {
  if (!validPid(pid)) throw new TypeError('pid must be a positive safe integer');
  if (quotaToken !== undefined) {
    return { claimed: false, reason: 'automatic-quota-restart-disabled' };
  }
  const paths = ensureRuntimeDirectory(repoRoot);
  const token = randomBytes(32).toString('hex');
  const owner = { version: OWNER_SCHEMA, token, pid, createdAt: now(), reservation: true };
  if (detaching) owner.detaching = true;
  if (!validToken(token) || !validTime(owner.createdAt)) throw new Error('invalid ownership entropy or time');
  try {
    fs.mkdirSync(paths.ownerDirectory, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return reclaimStaleOwnership(paths, owner, randomBytes, isProcessAlive);
  }
  writeJsonAtomically(paths.ownerFile, owner, randomBytes);
  return { claimed: true, token, owner };
}

function reclaimStaleOwnership(paths, owner, randomBytes, isProcessAlive) {
  const { token } = owner;
  const root = path.dirname(paths.directory);
  const inspected = inspectRunOwnership(root, { isProcessAlive });
  if (!inspected.owned || inspected.live) return { claimed: false, reason: inspected.reason === 'invalid-owner' ? 'invalid-owner' : 'already-running' };
  // The detached child can be alive before it has replaced its parent's PID.
  if (inspected.owner.detaching && inspected.owner.reservation) {
    return { claimed: false, reason: 'unconfirmed-detach' };
  }
  const exit = readRegularJson(paths.exitFile, isRunExitRecord);
  const matchingExit = exit?.token === inspected.owner.token;
  if (matchingExit ? exit.cleanupFailed : inspected.owner.progress) {
    return { claimed: false, reason: 'unconfirmed-cleanup' };
  }
  const reread = readRegularJson(paths.ownerFile, validOwner);
  if (!reread || reread.token !== inspected.owner.token || reread.pid !== inspected.owner.pid) {
    return { claimed: false, reason: 'already-running' };
  }
  // The same retired directory blocks a second claimant from renaming a newer owner.
  const staleDirectory = `${paths.ownerDirectory}.stale-${reread.token}`;
  try {
    fs.renameSync(paths.ownerDirectory, staleDirectory);
    fs.mkdirSync(paths.ownerDirectory, { mode: 0o700 });
    writeJsonAtomically(paths.ownerFile, owner, randomBytes);
    return { claimed: true, token, owner, reclaimed: true };
  } catch {
    return { claimed: false, reason: 'already-running' };
  }
}

function adoptRunOwnership(repoRoot, { token, pid = process.pid, now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  if (!validToken(token) || !validPid(pid)) return { adopted: false, reason: 'invalid-token' };
  const paths = ensureRuntimeDirectory(repoRoot);
  const owner = readRegularJson(paths.ownerFile, validOwner);
  if (!owner || owner.token !== token) return { adopted: false, reason: 'invalid-token' };
  const adopted = { ...owner, pid, createdAt: now(), reservation: false };
  delete adopted.detaching;
  if (!validTime(adopted.createdAt)) return { adopted: false, reason: 'invalid-owner' };
  writeJsonAtomically(paths.ownerFile, adopted, randomBytes);
  return { adopted: true, token, owner: adopted };
}

function releaseOwnership(paths, token) {
  const owner = readRegularJson(paths.ownerFile, validOwner);
  if (!owner || owner.token !== token) return false;
  fs.unlinkSync(paths.ownerFile);
  try {
    fs.rmdirSync(paths.ownerDirectory);
    return true;
  } catch {
    return false;
  }
}

function updateRunProgress(repoRoot, { token, progress, randomBytes = crypto.randomBytes } = {}) {
  if (!validToken(token) || !validCoordinates(progress)) throw new TypeError('invalid progress');
  const paths = ensureRuntimeDirectory(repoRoot);
  const owner = readRegularJson(paths.ownerFile, validOwner);
  if (!owner || owner.token !== token) return false;
  writeJsonAtomically(paths.ownerFile, { ...owner, progress }, randomBytes);
  return true;
}

function recordRunExit(repoRoot, { token, exitCode, reason, cause, cleanupFailed, now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  if (!validToken(token) || !outcomes.has(exitCode)) throw new TypeError('token and audit exit code are required');
  const paths = ensureRuntimeDirectory(repoRoot);
  const owner = readRegularJson(paths.ownerFile, validOwner);
  if (!owner || owner.token !== token) return { recorded: false, reason: 'invalid-owner' };
  const record = {
    version: EXIT_SCHEMA,
    token,
    exitCode,
    outcome: outcomes.get(exitCode),
    restartEligible: exitCode === 4,
    recordedAt: now(),
  };
  if (cause !== undefined) record.cause = cause;
  if (cleanupFailed !== undefined) record.cleanupFailed = cleanupFailed;
  if (owner.progress) record.progress = owner.progress;
  if (!validTime(record.recordedAt)) throw new Error('invalid exit time');
  if (!isRunExitRecord(record)) throw new TypeError('invalid exit metadata');
  const diagnostic = auditReason(reason);
  if (diagnostic) record.reason = diagnostic;
  writeJsonAtomically(paths.exitFile, record, randomBytes);
  return { recorded: true, record, released: !cleanupFailed && releaseOwnership(paths, token) };
}

function isSeedBaselineRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && value.version === SEED_SCHEMA &&
    validTime(value.capturedAt) && Array.isArray(value.paths) &&
    value.paths.every((entry) => typeof entry === 'string');
}

// Persist the local-planning seed baseline: the working-tree dirty paths captured on the clean
// seeded clone at `gsd-relay init`. A run reads this instead of re-snapshotting the live tree, so a
// prior crashed run's uncommitted leftovers can never masquerade as seed dirt.
function writeSeedBaseline(repoRoot, { paths, now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  if (!Array.isArray(paths) || !paths.every((entry) => typeof entry === 'string')) {
    throw new TypeError('seed baseline paths must be an array of strings');
  }
  const runtime = ensureRuntimeDirectory(repoRoot);
  const record = { version: SEED_SCHEMA, paths: [...paths].sort(), capturedAt: now() };
  if (!validTime(record.capturedAt)) throw new Error('invalid seed capture time');
  writeJsonAtomically(runtime.seedFile, record, randomBytes);
  return { written: true, record };
}

// Return the recorded seed paths (sorted) or null when none is recorded or it is malformed/unsafe.
function readSeedBaseline(repoRoot, { strict = false } = {}) {
  try {
    const record = readRegularJson(ensureRuntimeDirectory(repoRoot).seedFile, isSeedBaselineRecord, { strict });
    return record ? record.paths : null;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

// Whether a seed file is PRESENT, regardless of whether it is valid. Lets `init` refuse to re-capture
// over an existing seed even when it is corrupt — readSeedBaseline cannot distinguish a corrupt seed
// from an absent one (both read as null), and silently re-capturing a corrupt one from a now-dirty
// tree would reopen the crash-relaunch gap. Does not create the runtime directory.
function hasSeedBaseline(repoRoot) {
  try {
    return fs.lstatSync(runtimePaths(repoRoot).seedFile, { throwIfNoEntry: false }) != null;
  } catch {
    return false;
  }
}

function releaseRunOwnership(repoRoot, { token } = {}) {
  if (!validToken(token)) return false;
  try {
    return releaseOwnership(ensureRuntimeDirectory(repoRoot), token);
  } catch {
    return false;
  }
}

function readLastExit(repoRoot, { strict = false } = {}) {
  try {
    const paths = runtimePaths(repoRoot);
    const directory = fs.lstatSync(paths.directory, { throwIfNoEntry: false });
    if (!directory) return null;
    if (!directory.isDirectory()) throw new Error('runtime directory is unsafe');
    return readRegularJson(paths.exitFile, isRunExitRecord, { strict });
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

module.exports = {
  claimRunOwnership, adoptRunOwnership, inspectRunOwnership,
  recordRunExit, readLastExit, isRunExitRecord, releaseRunOwnership, updateRunProgress,
  writeSeedBaseline, readSeedBaseline, hasSeedBaseline, isSeedBaselineRecord, isRelayRuntimePath,
};
