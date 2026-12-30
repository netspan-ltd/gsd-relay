'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readPlanningPolicy } = require('../gsd.js');
const { EXIT_CODES, runPhaseLoop, selectNextStep } = require('../orchestrator.js');
const { runClaudeStep } = require('../adapters/claude.js');
const { runCodexStep } = require('../adapters/codex.js');

const phases = {
  workRemaining: true, nextPhase: '1', currentPhase: '1',
  phases: [{ id: '1', name: 'Fixture', hasContext: true, plans: [], roadmapComplete: false, verificationStatus: 'missing' }],
};
const planned = {
  ...phases, phases: [{ ...phases.phases[0], plans: [{ id: '01-01', wave: 1, hasSummary: false, halted: false }] }],
};
const fresh = '---\nphase: "1"\nstatus: draft\nnyquist_compliant: false\n---\n\n## Per-Task Verification Map\n\n| Task ID | Plan |\n| --- | --- |\n| 1-01 | Fixture |\n';

function fixture(t, workflow) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-planning-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  const dir = path.join(root, '.planning/phases/01-fixture');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning/config.json'), JSON.stringify(
    workflow === undefined ? {} : { workflow },
  ));
  const tools = path.join(root, 'fixture-gsd-tools.cjs');
  // Synthesise the documented native query contract. The provider boundary below
  // still uses the real CLI adapters, including process lifecycle handling.
  fs.writeFileSync(tools, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const config = JSON.parse(fs.readFileSync('.planning/config.json'));
    const workflow = config.workflow ?? {};
    let payload;
    switch (args[1]) {
      case 'runtime-identity':
        payload = { packageName: '@opengsd/gsd-core', version: '1.21.0' }; break;
      case 'init.plan-phase':
        payload = { phase_found: true, phase_number: '01', padded_phase: '01',
          phase_dir: process.cwd() + '/.planning/phases/01-fixture',
          research_enabled: workflow.research ?? true,
          nyquist_validation_enabled: workflow.nyquist_validation ?? true }; break;
      case 'frontmatter.get': {
        const source = fs.readFileSync(args[2], 'utf8');
        const frontmatter = source.split('---')[1];
        payload = Object.fromEntries(frontmatter.trim().split('\\n').map(line => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon), line.slice(colon + 1).trim().replace(/"/g, '')];
        }));
        break;
      }
      default: throw new Error('unknown query: ' + args.join(' '));
    }
    console.log(JSON.stringify(payload));`);
  const validation = path.join(dir, '01-VALIDATION.md');
  const research = path.join(dir, '01-RESEARCH.md');
  return { root, validation, research,
    policy: (cwd, phase, runtime) => readPlanningPolicy(cwd, phase, runtime, { gsdToolsPath: tools }) };
}

async function dispatch(f, runtime, { report = fresh, before = phases, after = planned, once = true, priorReport, legacy = false } = {}) {
  const prompts = [], diagnostics = [];
  if (priorReport) {
    fs.writeFileSync(f.research, '## Validation Architecture\n');
    fs.writeFileSync(f.validation, priorReport);
  }
  let reads = 0;
  const fakeLaunch = (program, args, options) => {
    const launching = program === 'claude' || args[0] === 'exec';
    let output;
    if (launching) {
      prompts.push(args.at(-1));
      if (!priorReport && report !== null && !args.at(-1).includes('--skip-research')) {
        fs.writeFileSync(f.research, '## Validation Architecture\n');
        fs.writeFileSync(f.validation, report);
      }
      output = program === 'claude'
        ? { type: 'result', subtype: 'success', is_error: false, result: 'fixture planned' }
        : { type: 'turn.completed' };
    } else {
      return spawn(process.execPath, ['-e', 'console.log("Logged in using ChatGPT")'], options);
    }
    const records = program === 'codex'
      ? [{ type: 'item.completed', item: { type: 'agent_message', text: 'fixture planned' } }, output]
      : [output];
    return spawn(process.execPath, ['-e', 'console.log(process.argv[1])',
      records.map(record => JSON.stringify(record)).join('\n')], options);
  };
  const code = await runPhaseLoop({
    repoRoot: f.root, once, planningPolicy: f.policy,
    readState: () => ++reads === 1 ? before : after,
    readHead: () => reads === 1 ? 'before' : 'after',
    selectStep: (state, options) => {
      const step = selectNextStep(state, options);
      return step.stage === 'plan' ? { ...step, runtime, args: legacy ? '1 --auto --skip-research' : step.args } : step;
    },
    adapters: {
      claude: (step, options) => runClaudeStep(step, { ...options, spawnImpl: fakeLaunch }),
      codex: (step, options) => runCodexStep(step, { ...options, spawnImpl: fakeLaunch }),
    },
    stderr: { write: (text) => diagnostics.push(text) },
  });
  return { code, prompts, diagnostics: diagnostics.join('') };
}

for (const runtime of ['claude', 'codex']) {
  test(`planning policy reaches the native ${runtime} argument boundary without overriding research`, async (t) => {
    for (const [workflow, report] of [
      [undefined, fresh],
      [{ research: true, nyquist_validation: true }, fresh],
      [{ research: true, nyquist_validation: false }, null],
      [{ research: false, nyquist_validation: false }, null],
    ]) {
      const evidence = await dispatch(fixture(t, workflow), runtime, { report });
      assert.equal(evidence.code, EXIT_CODES.COMPLETE, evidence.diagnostics);
      assert.equal(evidence.prompts.length, 1);
      assert.equal(evidence.prompts[0].split('\n')[0],
        runtime === 'claude' ? '/gsd-plan-phase 1 --auto' : '/gsd:plan-phase 1 --auto');
      assert.doesNotMatch(evidence.prompts[0], /--skip-research|--research/);
    }
    for (const config of [{ research: false }, { research: false, nyquist_validation: true },
      { research: 'false' }, { nyquist_validation: 1 }, null]) {
      const evidence = await dispatch(fixture(t, config), runtime);
      assert.equal(evidence.code, EXIT_CODES.FAIL_SAFE, evidence.diagnostics);
      assert.equal(evidence.prompts.length, 0);
      assert.match(evidence.diagnostics, /research|nyquist_validation/i);
    }
  });
}

test('required Nyquist blocks unchanged, missing, malformed or wrong-phase planning output and resumed execution', async (t) => {
  const settings = { research: true, nyquist_validation: true };
  for (const [options, expected] of [
    [{ report: null }, /missing .*VALIDATION/],
    [{ legacy: true }, /missing .*VALIDATION/],
    [{ report: 'placeholder' }, /malformed VALIDATION/],
    [{ report: fresh.replace('| 1-01 | Fixture |', '') }, /malformed VALIDATION/],
    [{ report: fresh.replace('phase: "1"', 'phase: "2"') }, /different phase/],
    [{ priorReport: fresh }, /VALIDATION.md was unchanged/],
  ]) {
    const evidence = await dispatch(fixture(t, settings), 'claude', { ...options, once: false });
    assert.equal(evidence.code, EXIT_CODES.NEEDS_HUMAN, evidence.diagnostics);
    assert.equal(evidence.prompts.length, 1);
    assert.match(evidence.diagnostics, expected);
    if (options.legacy) assert.match(evidence.prompts[0], /1 --auto --skip-research/);
  }
  const resumed = fixture(t, settings);
  const missing = await dispatch(resumed, 'claude', { before: planned, report: null });
  assert.equal(missing.code, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(missing.prompts.length, 0);
  fs.writeFileSync(resumed.validation, fresh);
  fs.utimesSync(resumed.validation, 10, 10);
  fs.writeFileSync(resumed.research, '## Validation Architecture\n');
  const stale = await dispatch(resumed, 'claude', { before: planned, report: null });
  assert.equal(stale.code, EXIT_CODES.NEEDS_HUMAN);
  assert.equal(stale.prompts.length, 0);
  assert.match(stale.diagnostics, /older than its research/);
});
