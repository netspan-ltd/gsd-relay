'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { git, gitText } = require('./review-integration.js');
const { verifySourceFiles } = require('./review-prototype.js');
const { hash, digest, requireProof } = require('./review-wave.js');
const { registry } = require('./review-verification.js');

const platform = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
  '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
  '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home'];
const publicRegistryFlags = ['--registry=' + registry, '--ignore-scripts', '--ignore-pnpmfile',
  '--config.manage-package-manager-versions=false', '--config.pm-on-fail=error'];

function inventory(root, { links = false } = {}) {
  root = fs.realpathSync(root);
  const entries = [];
  let bytes = 0;
  function visit(name) {
    const file = path.join(root, name);
    const status = fs.lstatSync(file);
    requireProof(entries.length < 100000, 'Verification input inventory exceeds file bound');
    if (status.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(path.join(name, child));
    } else if (status.isSymbolicLink() && links) {
      const destination = fs.readlinkSync(file);
      const target = path.resolve(path.dirname(file), destination);
      requireProof(!path.isAbsolute(destination) && target.startsWith(root + path.sep) &&
        fs.realpathSync(target).startsWith(root + path.sep), 'Dependency link escapes the installation');
      entries.push([name, destination]);
    } else {
      requireProof(status.isFile() && (bytes += status.size) <= 1_500_000_000, 'Unsafe verification input');
      entries.push([name, status.mode & 0o111, digest(fs.readFileSync(file))]);
    }
  }
  visit('');
  return entries;
}

function toolsIdentity(tools) {
  for (const key of ['node', 'pnpm']) {
    requireProof(path.isAbsolute(tools[key]) && fs.realpathSync(tools[key]) === tools[key] &&
      fs.lstatSync(tools[key]).isFile(), 'Pinned tool must be a canonical regular file');
  }
  return hash({ node: digest(fs.readFileSync(tools.node)), pnpm: digest(fs.readFileSync(tools.pnpm)),
    npm: hash(inventory(tools.npm)) });
}

function capture(args, timeout, input) {
  const start = process.hrtime.bigint();
  const child = spawnSync('/usr/bin/bwrap', args, {
    env: {}, timeout, killSignal: 'SIGKILL', input, encoding: 'utf8', maxBuffer: 262144,
  });
  return { elapsedMs: Math.ceil(Number(process.hrtime.bigint() - start) / 1e6), finishedAt: Date.now(),
    exitCode: child.status, reaped: child.status !== null || child.signal !== null,
    signal: child.signal, timedOut: child.error?.code === 'ETIMEDOUT', stdout: child.stdout ?? '', stderr: child.stderr ?? '' };
}

function publicConfig(directory) {
  const file = path.join(directory, 'registry.npmrc');
  fs.writeFileSync(file, 'registry=' + registry + '\nstrict-ssl=true\n', { flag: 'wx', mode: 0o600 });
  return ['--ro-bind', file, '/config/npmrc', '--setenv', 'NPM_CONFIG_USERCONFIG', '/config/npmrc',
    '--setenv', 'PNPM_CONFIG_HOME', '/home/config', '--setenv', 'HOME', '/home',
    '--setenv', 'CI', 'true'];
}

function invokeAudit(spec, enrollment, scratch, claim) {
  const input = path.join(scratch, 'audit');
  fs.mkdirSync(input, { mode: 0o700 });
  const lock = git(spec.source, 'show', claim.inputs.candidate + ':pnpm-lock.yaml');
  requireProof(digest(lock) === claim.inputs.blobs['pnpm-lock.yaml'], 'Registry audit input changed');
  fs.writeFileSync(path.join(input, 'pnpm-lock.yaml'), lock, { flag: 'wx', mode: 0o600 });
  const ca = fs.realpathSync('/etc/ssl/certs/ca-certificates.crt');
  return capture([...platform, '--share-net', ...publicConfig(scratch),
    '--ro-bind', enrollment.tools.pnpm, '/toolchain/pnpm', '--ro-bind', input, '/audit',
    '--ro-bind', ca, '/etc/ssl/certs/ca-certificates.crt',
    '--ro-bind', fs.realpathSync('/etc/resolv.conf'), '/etc/resolv.conf',
    '--ro-bind', '/etc/hosts', '/etc/hosts', '--ro-bind', '/etc/nsswitch.conf', '/etc/nsswitch.conf',
    '--setenv', 'NODE_EXTRA_CA_CERTS', '/etc/ssl/certs/ca-certificates.crt',
    '--setenv', 'PATH', '/toolchain', '--chdir', '/audit', '--', '/toolchain/pnpm',
    'audit', '--audit-level=high', '--json', ...publicRegistryFlags, '--config.fetch-retries=0'], claim.deadlineMs);
}

function invokeLocal(spec, enrollment, scratch, claim) {
  const begin = Date.now();
  const source = path.join(scratch, 'source');
  const store = path.join(scratch, 'store');
  const metadata = enrollment.cache.metadata;
  fs.cpSync(enrollment.cache.store, store, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
  requireProof(hash(inventory(store)) === claim.inputs.store &&
    hash(inventory(metadata)) === claim.inputs.metadata, 'Provisioning input identity changed');
  git(scratch, 'clone', '--quiet', '--no-local', '--no-tags', '--single-branch', '--', spec.source, source);
  git(source, 'remote', 'remove', 'origin');
  git(source, 'checkout', '--quiet', '--detach', claim.inputs.candidate);
  requireProof(gitText(source, 'rev-parse', 'HEAD^{tree}') === claim.inputs.tree &&
    !fs.existsSync(path.join(source, 'node_modules')), 'Provisioning checkout is not the clean candidate');
  const common = [...platform, ...publicConfig(scratch),
    '--ro-bind', enrollment.tools.node, '/toolchain/bin/node',
    '--ro-bind', enrollment.tools.npm, '/toolchain/lib/node_modules/npm',
    '--symlink', '../lib/node_modules/npm/bin/npm-cli.js', '/toolchain/bin/npm',
    '--ro-bind', enrollment.tools.pnpm, '/toolchain/pnpm/12.31.0/pnpm',
    '--setenv', 'NETSPAN_TOOLCHAIN_DIR', '/toolchain',
    '--setenv', 'PATH', '/toolchain/bin:/toolchain/pnpm/12.31.0:/usr/bin',
    '--setenv', 'GIT_CONFIG_NOSYSTEM', '1', '--setenv', 'GIT_TERMINAL_PROMPT', '0',
    '--setenv', 'GIT_ALLOW_PROTOCOL', 'file'];
  const remaining = () => {
    const time = claim.deadlineMs - (Date.now() - begin);
    requireProof(time > 0, 'Local verification exceeded its deadline');
    return time;
  };
  const provision = capture([...common, '--bind', store, '/store', '--bind', source, '/candidate',
    '--ro-bind', metadata, '/home/.cache/pnpm/v12/metadata-full', '--chdir', '/candidate', '--',
    '/toolchain/pnpm/12.31.0/pnpm', 'install', '--offline', '--frozen-lockfile', '--store-dir=/store', '--config.verify-store-integrity=true', ...publicRegistryFlags], remaining());
  requireProof(hash(inventory(metadata)) === claim.inputs.metadata, 'Public registry metadata changed during provisioning');
  if (provision.exitCode !== 0 || !provision.reaped || provision.signal !== null || provision.timedOut) {
    return { ...provision, provision: { store: claim.inputs.store, metadata: claim.inputs.metadata,
      execution: provision } };
  }
  requireProof(gitText(source, 'status', '--porcelain', '--ignored=matching') === '!! node_modules/', 'Provisioning changed candidate files');
  const modules = path.join(source, 'node_modules');
  const manifest = inventory(modules, { links: true });
  const workspace = manifest.find(([file]) => file === '.pnpm-workspace-state-v1.json');
  requireProof(workspace, 'Missing generated pnpm workspace state');
  for (const dir of ['.vite', '.vite-temp', '.vitest-cache']) {
    fs.mkdirSync(path.join(modules, dir), { recursive: true });
  }
  requireProof(gitText(source, 'rev-parse', 'HEAD', 'HEAD^{tree}') ===
    claim.inputs.candidate + '\n' + claim.inputs.tree, 'Provisioned verification candidate changed');
  verifySourceFiles(source);
  const result = capture([...common, '--ro-bind', source, '/candidate', '--ro-bind', store, '/store',
    ...['.vite', '.vite-temp', '.vitest-cache'].flatMap((name) => ['--tmpfs', '/candidate/node_modules/' + name]),
    '--chdir', '/candidate', '--', '/toolchain/bin/node', spec.projectVerification.localEntry], remaining());
  requireProof(isDeepStrictEqual(inventory(modules, { links: true }), manifest), 'Installed dependency bytes changed during verification');
  return { ...result, elapsedMs: Date.now() - begin,
    provision: { store: claim.inputs.store, metadata: claim.inputs.metadata,
      installed: hash(manifest.filter(([file]) => file !== workspace[0])), workspaceState: hash(workspace),
      execution: provision } };
}

function runProjectOperation(spec, enrollment, kind, claim) {
  const toolchain = toolsIdentity(enrollment.tools);
  requireProof(toolchain === claim.inputs.toolchain, 'Verification toolchain identity changed');
  const scratch = fs.mkdtempSync(path.join(spec.journal, 'verification-'));
  try {
    const result = kind === 'audit' ? invokeAudit(spec, enrollment, scratch, claim) :
      invokeLocal(spec, enrollment, scratch, claim);
    requireProof(toolsIdentity(enrollment.tools) === toolchain, 'Verification tools changed during execution');
    return { ...result, toolchain, claim: hash(claim) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const completionSyntaxPath = 'lib/evidence-row.mjs';
const completionSyntaxCommand = 'node --check ' + completionSyntaxPath;

function checkCompletionSyntax(enrollment, expected) {
  const { spec, tools } = enrollment;
  const file = path.join(spec.source, completionSyntaxPath);
  requireProof(fs.realpathSync(file) === file && fs.lstatSync(file).isFile() &&
    toolsIdentity(tools) === spec.projectVerification.toolchain &&
    digest(fs.readFileSync(file)) === expected, 'Completion syntax input or pinned tool changed');
  const args = [...platform, '--ro-bind', tools.node, '/toolchain/node', '--dir', '/candidate',
    '--ro-bind', file, '/candidate/' + completionSyntaxPath, '--chdir', '/candidate',
    '--', '/toolchain/node', '--check', completionSyntaxPath];
  const result = capture(args, 10000);
  requireProof(toolsIdentity(tools) === spec.projectVerification.toolchain &&
    digest(fs.readFileSync(file)) === expected, 'Completion syntax input changed during verification');
  return { ...result, invocation: hash(args), input: expected, toolchain: spec.projectVerification.toolchain };
}

module.exports = { checkCompletionSyntax, completionSyntaxPath, completionSyntaxCommand, capture, platform, inventory, toolsIdentity, runProjectOperation };
