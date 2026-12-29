'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const packageJson = require('../package.json');
const rawConfig = require('../orchestrator.json');
const { GSD_VERSION, RUNTIMES, validateOrchestratorConfig } = require('../orchestrator-config.js');
const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

function assertPackageContract(manifest) {
  const forbiddenManifestKeys = [
    'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
    'bundledDependencies', 'bundleDependencies', 'scripts',
  ];
  assert.equal(manifest.version, '1.0.1');
  assert.equal(manifest.name, '@netspan/gsd-relay');
  assert.notEqual(manifest.private, true);
  assert.equal(manifest.license, 'MIT');
  assert.deepEqual(manifest.publishConfig, { registry: 'https://registry.npmjs.org/', access: 'public' });
  assert.equal(manifest.engines.node, '>=22.16.0');
  assert.deepEqual(manifest.bin, { 'gsd-relay': 'bin/gsd-relay.js' });
  for (const key of forbiddenManifestKeys) assert.equal(Object.hasOwn(manifest, key), false, key);
}

test('release candidate aligns publishable package metadata, shared pin and operating guide', () => {
  assertPackageContract(packageJson);

  assert.deepEqual(rawConfig, {
    schema_version: 1,
    gsd_version: '1.21.0',
    runtimes: ['claude', 'codex'],
  });
  assert.equal(GSD_VERSION, '1.21.0');
  assert.deepEqual(RUNTIMES, ['claude', 'codex']);
  assert.deepEqual(validateOrchestratorConfig(rawConfig), {
    gsdVersion: GSD_VERSION,
    runtimes: RUNTIMES,
  });

  assert.match(readme, /npx @opengsd\/gsd-core@1\.21\.0 --claude --global/);
  assert.match(readme, /npx @opengsd\/gsd-core@1\.21\.0 --codex --global/);
  assert.match(readme, /existing.*\.planning\/ROADMAP\.md/is);
  assert.ok(readme.includes('node "$RELAY_DIR/bin/gsd-relay.js" init'));
  assert.match(readme, /\| `run` \| Continue/);
  assert.match(readme, /\| `run --once` \|/);
  assert.match(readme, /\| `run --verify-only` \|/);
  assert.doesNotMatch(readme, /@opengsd\/gsd-core@(?!1\.21\.0\b)/);
  assert.doesNotMatch(readme, /API key|pay-as-you-go|API fallback/i);
});


// The expected package contents follow the already accepted runtime artifact.
const expectedFiles = [
  "LICENSE",
  "README.md",
  "adapters/claude-review.js",
  "adapters/claude.js",
  "adapters/codex.js",
  "bin/gsd-relay.js",
  "docs/ROLLOUT.md",
  "exit-diagnostics.js",
  "gsd.js",
  "native-milestone.js",
  "orchestrator-config.js",
  "orchestrator.js",
  "orchestrator.json",
  "package.json",
  "process-lifecycle.js",
  "release-gate.js",
  "resume-boundary.js",
  "resume-menu.js",
  "review-command.js",
  "review-final.js",
  "review-integration.js",
  "review-isolation.js",
  "review-local-planning.js",
  "review-nyquist-evidence.js",
  "review-operator.js",
  "review-phase-audit.js",
  "review-prototype.js",
  "review-response.js",
  "review-runtime.js",
  "review-verification.js",
  "review-wave.js",
  "runtime-state.js",
  "selftest.js",
  "watchdog.js"
];

function assertPackInventory(report) {
  assert.equal(report.name, '@netspan/gsd-relay');
  assert.equal(report.version, '1.0.1');
  assert.deepEqual(report.files.map(file => file.path).sort(), [...expectedFiles].sort());
  assert.notEqual(report.files.find(file => file.path === 'bin/gsd-relay.js').mode & 0o111, 0);
}

test('npm packs exactly the approved runtime paths with an executable entry point', () => {
  const [report] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--offline', '--json'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
  }));
  assertPackInventory(report);
  assert.throws(() => assertPackInventory({ ...report, files: [...report.files, { path: '.planning/STATE.md' }] }));
  const withoutExecutable = report.files.map(file => file.path === 'bin/gsd-relay.js' ? { ...file, mode: 0o644 } : file);
  assert.throws(() => assertPackInventory({ ...report, files: withoutExecutable }));
});

test('package safeguards reject a replacement entry point and install lifecycle hooks', () => {
  assert.throws(() => assertPackageContract({ ...packageJson, bin: { 'gsd-relay': 'gsd.js' } }));
  assert.throws(() => assertPackageContract({ ...packageJson, scripts: { postinstall: 'exit 1' } }));
});
