'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { reviewPacket } = require('./review-integration.js');
const { requireProof } = require('./review-wave.js');

function runIsolatedPacketFixture(prepare, script) {
  requireProof(process.platform === 'linux' && typeof script === 'string' && script.length <= 8192,
    'A bounded Linux reviewer fixture is required');
  const packet = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-review-os-'));
  try {
    const manifest = prepare(packet);
    // Expose only a copy of verified input and the system toolchain. No implementation path,
    // user home, Git credentials, repo metadata, writable checkout, inherited network or provider.
    const result = spawnSync('/usr/bin/bwrap', [
      '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
      '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--dir', '/home', '--ro-bind', packet, '/review', '--remount-ro', '/',
      '--setenv', 'HOME', '/home', '--setenv', 'PATH', '/usr/bin',
      '--chdir', '/review', '--', '/usr/bin/sh', '-c', script,
    ], { env: {}, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8' });
    requireProof(!result.error && result.status === 0, 'OS reviewer fixture unavailable or failed');
    return { manifest, stdout: result.stdout };
  } finally {
    fs.rmSync(packet, { recursive: true, force: true });
  }
}

function runIsolatedReviewerFixture(directory, script) {
  return runIsolatedPacketFixture((packet) => reviewPacket(directory, packet), script);
}

module.exports = { runIsolatedReviewerFixture, runIsolatedPacketFixture };
