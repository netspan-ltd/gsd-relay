'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { readDirtyPaths } = require('./resume-boundary.js');
const { auditReason } = require('./exit-diagnostics.js');
const { EXIT_CODES, selectNextStep } = require('./orchestrator.js');
const { phaseKey, resolveVerificationReport } = require('./gsd.js');

function verificationReport(root, phase) {
  if (typeof phase !== 'string' || !/^\d+(?:\.\d+)*$/.test(phase)) return null;
  const phasesDir = path.join(root, '.planning', 'phases');
  try {
    if (!fs.lstatSync(path.dirname(phasesDir)).isDirectory() || !fs.lstatSync(phasesDir).isDirectory()) return null;
    const matches = fs.readdirSync(phasesDir, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory() && phaseKey(entry.name.split('-', 1)[0]) === phaseKey(phase));
    if (matches.length !== 1) return null;
    const directory = path.resolve(phasesDir, matches[0].name);
    const file = resolveVerificationReport(root, directory);
    if (!file) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(4096);
      return auditReason(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function askChoice(stdin, stdout) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  return new Promise((resolve) => {
    rl.once('close', () => resolve(''));
    rl.question('Choose an action: ', (answer) => { resolve(answer); rl.close(); });
  });
}

async function resumeMenu({ cwd, stdin, stdout, runtimeState, readState, choose = askChoice }) {
  const ownership = runtimeState.inspectRunOwnership(cwd);
  const record = runtimeState.readLastExit(cwd, { strict: true });
  stdout.write(record ? `Last relay exit: ${record.outcome} (${record.exitCode})\n` : 'No relay exit recorded.\n');
  if (record?.cause) stdout.write(`Stop cause: ${record.cause}\n`);
  if (record?.reason) stdout.write(`${auditReason(record.reason)}\n`);
  if (ownership.reason !== 'unowned') {
    stdout.write('Recovery unavailable while ownership is active or unsafe.\n');
    return EXIT_CODES.NEEDS_HUMAN;
  }
  if (!stdin.isTTY || !stdout.isTTY) return 0;

  let state, step;
  try {
    state = await readState(cwd);
    step = selectNextStep(state);
    stdout.write(`Current GSD stage: ${step.stage}${step.phase ? ` phase ${step.phase}` : ''}\n`);
  } catch { stdout.write('Current GSD stage unavailable.\n'); }

  const choices = [];
  const lastProgress = record?.progress;
  const phase = step?.phase ?? lastProgress?.phase;
  const report = verificationReport(cwd, phase);
  if (report) choices.push(['Show verification report excerpt', () => stdout.write(`${report}\n`)]);
  const dirty = readDirtyPaths(cwd);
  if (dirty === null || dirty.length) choices.push(['Show working-tree status', () => {
    const paths = dirty?.map((entry) => auditReason(entry).replace(/\s+/g, ' ')).join(', ');
    stdout.write(paths ? `Working-tree paths: ${paths}\n` : 'Working-tree status unavailable.\n');
  }]);

  const activePhase = step?.phase ? state.phases.find(({ id }) => id === phase) : undefined;
  const samePhase = lastProgress && phaseKey(lastProgress.phase) === phaseKey(phase);
  const gap = activePhase?.verificationStatus === 'gaps_found';
  if (step && step.stage !== 'complete' && !record?.cleanupFailed) {
    const sameAttempt = samePhase && (lastProgress.stage === step.stage || lastProgress.stage === 'autonomous');
    const runtime = gap ? 'claude' : (sameAttempt ? lastProgress.runtime : step.runtime);
    if (runtime === 'claude' || runtime === 'codex') {
      choices.push([`Show interactive ${runtime} handoff`, () => {
        stdout.write(`Run in this checkout: ${runtime}\n`);
        const prefix = runtime === 'claude' ? 'In Claude:\n/gsd-' : 'In Codex:\n$gsd-';
        if (gap) stdout.write(`In Claude:\n/gsd-plan-phase ${phase} --gaps\n`);
        else if (step.runtime && sameAttempt && lastProgress.stage === 'autonomous') {
          stdout.write(`${prefix}autonomous --only ${phase}\n`);
        } else if (step.stage === 'verify') {
          stdout.write(`${prefix}execute-phase ${phase} --no-transition\n`);
        } else if (step.stage === 'execute') {
          stdout.write(`${prefix}execute-phase ${phase} --wave ${step.wave} --no-transition\n`);
          if (dirty?.length) stdout.write('Review the working-tree changes before resuming the wave.\n');
        }
      }, true]);
    }
  }
  if (!choices.length) return 0;
  choices.forEach(([label], index) => stdout.write(`${index + 1}. ${label}\n`));
  stdout.write('0. Exit\n');
  const answer = await choose(stdin, stdout);
  if (!/^[1-9][0-9]*$/.test(answer) || Number(answer) > choices.length) return 0;
  const [, show, actionable] = choices[Number(answer) - 1];
  if (actionable) {
    const currentState = await readState(cwd);
    const current = selectNextStep(currentState);
    const latest = runtimeState.readLastExit(cwd, { strict: true });
    const currentPhase = currentState.phases?.find(({ id }) => id === current.phase);
    if (runtimeState.inspectRunOwnership(cwd).reason !== 'unowned' || latest?.token !== record?.token ||
        current.phase !== step.phase || current.stage !== step.stage || current.wave !== step.wave ||
        current.runtime !== step.runtime || currentPhase?.verificationStatus !== activePhase?.verificationStatus) {
      stdout.write('GSD state or relay ownership changed. Run gsd-relay resume again.\n');
      return EXIT_CODES.NEEDS_HUMAN;
    }
  }
  show();
  return 0;
}

module.exports = { resumeMenu };
