'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { phaseKey, readGsdState, readPhasePlanIndex } = require('./gsd.js');

const digest = (value) => createHash('sha256').update(value).digest('hex');
const hash = (value) => digest(JSON.stringify(value));
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const phasePattern = /^\d+(?:\.\d+)*$/;

function requireProof(condition, detail) {
  if (!condition) throw new Error(detail);
}

function planningFiles(root) {
  const planning = path.join(root, '.planning');
  const files = Object.create(null);
  let count = 0;
  function visit(directory, prefix = '') {
    requireProof(fs.lstatSync(directory).isDirectory(), 'Unsafe planning directory');
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (name === 'relay-review-prototype.json') continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file, name + '/');
        continue;
      }
      const stat = fs.lstatSync(file);
      requireProof(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024 && ++count <= 512, 'Unsupported planning artifact');
      files[name] = digest(fs.readFileSync(file));
    }
  }
  visit(planning);
  return Object.fromEntries(Object.entries(files).sort(([left], [right]) => left < right ? -1 : 1));
}

function inspectWave(root, { phase, wave }, { readState = readGsdState, readIndex = readPhasePlanIndex } = {}) {
  const state = readState(root);
  const index = readIndex(root, phase);
  const current = state.phases?.find(({ id }) => phaseKey(id) === phaseKey(phase));
  requireProof(state.workRemaining === true && phaseKey(state.nextPhase) === phaseKey(phase) &&
    phaseKey(state.currentPhase) === phaseKey(phase) && state.stateStatus === 'executing' &&
    current?.hasContext && !current.roadmapComplete &&
    [null, 'missing'].includes(current.verificationStatus) && phaseKey(index.phase) === phaseKey(phase) &&
    index.has_checkpoints === false && Array.isArray(current.plans) && Array.isArray(index.plans) &&
    current.plans.length === index.plans.length, 'Unproven GSD wave or human checkpoint');
  const plans = Object.create(null);
  for (const plan of index.plans) {
    const matching = current.plans.find(({ id }) => id === plan.id);
    requireProof(typeof plan.id === 'string' && idPattern.test(plan.id) && !Object.hasOwn(plans, plan.id) &&
      Number.isSafeInteger(plan.wave) && plan.wave > 0 && typeof plan.has_summary === 'boolean' &&
      plan.halted === false && plan.gap_closure === false && plan.autonomous === true &&
      Array.isArray(plan.blocked_by) && plan.blocked_by.length === 0 &&
      matching?.wave === plan.wave && matching.hasSummary === plan.has_summary,
    'Unproven GSD plan evidence');
    plans[plan.id] = { wave: plan.wave, done: plan.has_summary, ready: plan.ready === true };
  }
  const selected = Object.keys(plans).filter((id) => plans[id].wave === wave);
  requireProof(selected.length === 1 && Object.values(plans).some((plan) => plan.wave > wave && !plan.done) &&
    Object.values(plans).every((plan) => plan.wave >= wave || plan.done), 'Wave must be non-final, single-plan, and in order');
  const files = planningFiles(root);
  const summaryNames = Object.keys(files).filter((name) =>
    name.startsWith('phases/') && name.endsWith('/' + selected[0] + '-PLAN.md'));
  requireProof(summaryNames.length === 1 && files['ROADMAP.md'] && files['REQUIREMENTS.md'] &&
    files['config.json'] && files['STATE.md'], 'Missing or ambiguous review inputs');
  const config = fs.readFileSync(path.join(root, '.planning/config.json'));
  requireProof(digest(config) === files['config.json'] && JSON.parse(config).commit_docs === false,
    'Prototype requires explicit local-planning configuration');
  const selectedPlan = path.join(root, '.planning', summaryNames[0]);
  const planText = fs.readFileSync(selectedPlan, 'utf8');
  const taskTags = planText.match(/<task(?=\s|>)[^>]*>/gi) ?? [];
  requireProof(digest(planText) === files[summaryNames[0]] && taskTags.length > 0 &&
    taskTags.every((tag) => tag === '<task type="auto">') &&
    !/checkpoint:|<precondition\b|blocking-human/i.test(planText), 'Unproven GSD plan checkpoint or task type');
  const summary = summaryNames[0].replace(/-PLAN\.md$/, '-SUMMARY.md');
  return { selected: selected[0], plans, files, summary };
}

function validateWaveResult(before, after) {
  const expected = Object.fromEntries(Object.entries(before.plans).map(([id, plan]) =>
    [id, id === before.selected ? { ...plan, done: true, ready: false } : { ...plan, ready: false }]));
  const observed = Object.fromEntries(Object.entries(after.plans).map(([id, plan]) => [id, { ...plan, ready: false }]));
  requireProof(before.selected === after.selected && before.summary === after.summary &&
    hash(expected) === hash(observed) && !before.files[before.summary] && after.files[after.summary], 'Unexpected GSD wave result');
  const comparable = ({ files, summary }) => Object.fromEntries(Object.entries(files).filter(([name]) =>
    name !== summary));
  requireProof(hash(comparable(before)) === hash(comparable(after)), 'Planning input or dependent evidence changed during the wave');
}

module.exports = { digest, hash, idPattern, phasePattern, requireProof, planningFiles, inspectWave, validateWaveResult };
