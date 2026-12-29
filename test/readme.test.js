'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { main } = require('../bin/gsd-relay.js');
const { GSD_VERSION } = require('../orchestrator-config.js');
const { EXIT_CODES, runPhaseLoop, selectNextStep } = require('../orchestrator.js');

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

async function help(args, expected) {
  const output = [];
  const exitCode = await main(args, {
    stdout: { write: (line) => output.push(line) },
    stderr: { write: () => assert.fail('help must not write stderr') },
  });
  assert.equal(exitCode, 0);
  assert.equal(output.join(''), expected);
}

test('README installation path matches package metadata and public CLI help', async () => {
  const packageJson = require('../package.json');
  assert.equal(packageJson.name, '@netspan/gsd-relay');
  assert.deepEqual(Object.keys(packageJson.dependencies ?? {}), []);
  assert.match(readme, /Node\.js 22\.16\.0 or later/);
  assert.ok(readme.includes('gsd-relay --help'));
  for (const example of [
    'npm install -g @netspan/gsd-relay',
    'npm install -g @netspan/gsd-relay@1.0.2',
    'npx @netspan/gsd-relay --help',
    'npx @netspan/gsd-relay@1.0.2 --help',
    'npm install -D --save-exact @netspan/gsd-relay@1.0.2',
    'npm exec -- gsd-relay --help',
    'npm install -g "$PWD/netspan-gsd-relay-1.0.2.tgz"',
    'gsd-relay review preflight /path/to/private/enrollment.json',
    'gsd-relay review run /path/to/private/enrollment.json',
    'gsd-relay review resume /path/to/private/enrollment.json',
    'gsd-relay --version',
  ]) assert.ok(readme.includes(example), example);
  const obsolete = /RELAY_DIR|\bnode(?:js)?\s+[^\n]*bin[\\/]gsd-relay\.js|npm publication is pending/i;
  for (const doc of [readme, fs.readFileSync(path.join(__dirname, '../docs/ROLLOUT.md'), 'utf8')]) {
    assert.doesNotMatch(doc, obsolete);
  }
  for (const example of ['node "$RELAY_DIR/bin/gsd-relay.js" review --help',
    'node /tmp/relay/bin/gsd-relay.js status', 'npm publication is pending']) assert.match(example, obsolete);
  assert.match(readme, /SHA256SUMS/);
  assert.match(readme, /claude auth status --json/);
  assert.match(readme, /codex login status/);
  assert.match(readme, new RegExp(`npx @opengsd/gsd-core@${GSD_VERSION} --claude --global`));
  assert.match(readme, new RegExp(`npx @opengsd/gsd-core@${GSD_VERSION} --codex --global`));
  assert.match(readme, /\.planning\/ROADMAP\.md/);
  assert.ok(readme.includes('gsd-relay init'));
  assert.ok(readme.includes('gsd-relay run --once'));
  assert.doesNotMatch(readme, /npm publish|API key|pay-as-you-go|API fallback/i);

  await help([], 'Usage: gsd-relay [--help | --selftest]\n');
  await help(['init', '--help'], 'Usage: gsd-relay init\n');
  await help(['run', '--help'], 'Usage: gsd-relay run [--once | --verify-only] [--detach] [--trust-project]\n');
  await help(['watchdog', '--help'], 'Usage: gsd-relay watchdog\n');
  await help(['resume', '--help'], 'Usage: gsd-relay resume\n');
  await help(['status', '--help'], 'Usage: gsd-relay status\n');
  await help(['review', '--help'],
    'Usage: gsd-relay review <preflight|run|resume|reconcile-completion> <private-enrollment.json>\n');
});

function state({ hasContext = true, plans = [], verificationStatus = 'missing', roadmapComplete = false } = {}) {
  return {
    currentPhase: '1', nextPhase: '1', workRemaining: true, stateStatus: 'ready',
    phases: [{ id: '1', name: 'Fixture', hasContext, plans, verificationStatus, roadmapComplete, complete: false }],
  };
}

test('README modes, routing, audit outcomes, and verification boundary match executable behavior', async () => {
  for (const text of [
    'run --once', 'run --verify-only', 'run --detach',
    'Claude', 'Codex', 'Automatic quota-driven successor dispatch is disabled',
    'manual recovery', 'exact-candidate checks', 'Clean-checkout CI',
  ]) assert.ok(readme.includes(text), text);
  assert.match(readme, /\b0.*completion|\b3.*human|\b4.*quota|\b5.*fail-safe/s);

  assert.equal(selectNextStep(state({ hasContext: false })).runtime, 'claude');
  assert.equal(selectNextStep(state()).stage, 'plan');
  assert.equal(selectNextStep(state({ plans: [{ id: '01', wave: 1, hasSummary: false, halted: false }] })).runtime, 'codex');
  assert.equal(selectNextStep(state({ plans: [{ id: '01', wave: 1, hasSummary: true, halted: false }] })).stage, 'verify');
  assert.equal(selectNextStep(state(), { verifyOnly: true }).stage, 'needs-human');

  const before = state({ plans: [{ id: '01', wave: 1, hasSummary: false, halted: false }] });
  const after = state({ plans: [{ id: '01', wave: 1, hasSummary: true, halted: false }] });
  const heads = ['a'.repeat(40), 'b'.repeat(40)];
  let reads = 0;
  const calls = [];
  const exitCode = await runPhaseLoop({
    repoRoot: '/fixture',
    once: true,
    readState: () => [before, after][reads++],
    readHead: () => heads[reads - 1],
    adapters: {
      claude: async () => assert.fail('unexpected Claude call'),
      codex: async (step) => {
        calls.push(step);
        return { exitCode: 0, limit: null, lifecycle: { reaped: true, error: null } };
      },
    },
    prepareReissue: async () => ({ allowed: true }),
    stderr: { write: () => assert.fail('unexpected diagnostic') },
  });
  assert.equal(exitCode, EXIT_CODES.COMPLETE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].stage, 'execute');
});
