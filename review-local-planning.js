'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { capturePlanning, gitText, readReceipt, writeOnce } = require('./review-integration.js');
const { planningFiles, hash, digest, requireProof } = require('./review-wave.js');
const { readGsdWorkflow } = require('./gsd.js');

function localPlanning(spec) {
  return spec.planningMode === 'local';
}

function snapshotPath(spec, id) {
  requireProof(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), 'Invalid private planning snapshot identity');
  return path.join(spec.journal, 'planning-' + id + '.json');
}

function captureLocalPlanning(spec, root = spec.source) {
  requireProof(!fs.lstatSync(path.join(root, '.planning/relay-review-prototype.json'), { throwIfNoEntry: false }),
    'Local final review cannot share a non-final enrollment');
  const files = capturePlanning(root, planningFiles(root));
  const snapshot = { policy: hash(spec), source: gitText(root, 'rev-parse', 'HEAD'),
    tree: gitText(root, 'rev-parse', 'HEAD^{tree}'), workflow: hash(readGsdWorkflow(root)), files };
  requireProof(hash(files.map(({ name, sha }) => [name, sha])) === hash(Object.entries(planningFiles(root))),
    'Local planning changed while capturing');
  return { id: hash(snapshot), snapshot };
}

function storeLocalPlanning(spec, view) {
  writeOnce(snapshotPath(spec, view.id), view.snapshot);
  return view.id;
}

function readLocalPlanning(spec, id, source, root = spec.source) {
  const snapshot = readReceipt(snapshotPath(spec, id));
  requireProof(snapshot && hash(snapshot) === id && snapshot.policy === hash(spec) &&
    (source === undefined || snapshot.source === source) &&
    snapshot.tree === gitText(root, 'rev-parse', snapshot.source + '^{tree}'),
  'Missing or mismatched private planning snapshot');
  return snapshot;
}

function planningBlob(snapshot, file) {
  const name = file.slice('.planning/'.length);
  const entry = snapshot.files.find((f) => f.name === name);
  requireProof(file.startsWith('.planning/') && entry, 'Unbound private planning input: ' + file);
  const bytes = Buffer.from(entry.bytes, 'base64');
  requireProof(digest(bytes) === entry.sha, 'Private planning bytes changed');
  return bytes;
}

function planningChange(before, after, allowed) {
  const index = ({ files }) => new Map(files.map(({ name, sha }) => [name, sha]));
  const left = index(before);
  const right = index(after);
  requireProof(before.workflow === after.workflow &&
    [...new Set([...left.keys(), ...right.keys()])].every((name) =>
      left.get(name) === right.get(name) || allowed.includes('.planning/' + name)),
  'Unexpected private planning input or effective policy change');
}

function localApproval(spec, root = spec.source) {
  const anchor = readReceipt(path.join(spec.journal, 'phase-approval.json'));
  requireProof(anchor?.policy === hash(spec), 'Missing private planning approval');
  return readLocalPlanning(spec, anchor.planning, spec.base, root);
}

// Support the flat GSD checklist and the two recognised Traceability layouts. Compare the whole output to a projection
// from the approved bytes so additions, deletions and unrelated edits fail.
function verifyLocalRequirementsCompletion(spec, before, after, root = spec.source) {
  const file = '.planning/REQUIREMENTS.md';
  const approved = localApproval(spec, root);
  const original = planningBlob(approved, file);
  requireProof(original.equals(planningBlob(before, file)), 'Original requirements changed before native completion');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const roadmap = decoder.decode(planningBlob(approved, '.planning/ROADMAP.md'));
  const requirements = decoder.decode(original);
  const malformed = 'Unsupported or ambiguous approved requirements completion format';
  requireProof(!/\r|^[ \t]*(?:```|~~~)/m.test(roadmap) && !/\r|^[ \t]*(?:```|~~~)/m.test(requirements), malformed);
  requireProof(/^[1-9][0-9]*$/.test(spec.phase), malformed);
  const heading = new RegExp('^ {0,3}### Phase 0*' + spec.phase + ': [^\n]+$', 'm');
  const sections = roadmap.split(/(?=^ {0,3}#{1,6} )/m).filter((part) => heading.test(part));
  const fields = [...(sections[0] ?? '').matchAll(/^\*\*Requirements(?::\*\*|\*\*:) (.+)$/gm)];
  requireProof(sections.length === 1 && fields.length === 1, malformed);
  const ids = fields[0][1].split(/, */);
  requireProof(new Set(ids).size === ids.length && ids.every((id) => /^[A-Z][A-Z0-9]*-[0-9]+$/.test(id)), malformed);
  const lines = requirements.split('\n');
  const tables = lines.map((line, index) => line === '## Traceability' ? index : -1).filter((index) => index >= 0);
  requireProof(tables.length === 1, malformed);
  const table = tables[0];
  const header = lines.findIndex((line, index) => index > table && line !== '');
  const threeColumns = /^\| (?:Requirement|REQ-ID) \| Phase \| Status \|$/.test(lines[header]);
  const fourColumns = lines[header] === '| Requirement | Primary Phase | Also exercised in | Status |';
  const separator = threeColumns ? /^\|( *-{3,} *\|){3}$/ : /^\|( *-{3,} *\|){4}$/;
  requireProof((threeColumns || fourColumns) && separator.test(lines[header + 1]), malformed);
  const rows = [];
  for (let i = header + 2; lines[i]?.startsWith('|'); i++) rows.push(i);
  for (const id of ids) {
    const item = new RegExp('^- \\[([ x])\\] \\*\\*' + id + '\\*\\*: .+$');
    const phaseCell = 'Phase 0*' + spec.phase + (fourColumns ? '(?: \\([A-Z][A-Z0-9-]*\\))?' : '');
    const secondary = fourColumns ? ' [^|\\r\\n]+ \\|' : '';
    const row = new RegExp('^\\| ' + id + ' \\| ' + phaseCell + ' \\|' + secondary +
      ' (Pending|In Progress|Gaps Found|Complete) \\|$', 'i');
    const checklistId = new RegExp('^\\s*[-*+]\\s*\\[[^\\]\\r\\n]\\]\\s*\\*\\*' + id + '\\*\\*', 'i');
    const traceabilityId = new RegExp('^\\s*\\|\\s*' + id + '\\s*\\|', 'i');
    const items = lines.map((line, index) => checklistId.test(line) ? index : -1).filter((index) => index >= 0);
    const matchingRows = lines.map((line, index) => traceabilityId.test(line) ? index : -1)
      .filter((index) => index >= 0);
    requireProof(items.length === 1 && items[0] < table && item.test(lines[items[0]]) && matchingRows.length === 1 &&
      rows.includes(matchingRows[0]) && row.test(lines[matchingRows[0]]), malformed);
    const checklist = items[0];
    const traceability = matchingRows[0];
    const status = row.exec(lines[traceability])[1];
    requireProof((status.toLowerCase() === 'complete') === (item.exec(lines[checklist])[1] === 'x'), malformed);
    if (status.toLowerCase() === 'complete') continue;
    lines[checklist] = lines[checklist].replace('- [ ] ', '- [x] ');
    const end = ' |';
    lines[traceability] = lines[traceability].slice(0, -status.length - end.length) + 'Complete' + end;
  }
  requireProof(Buffer.from(lines.join('\n')).equals(planningBlob(after, file)),
    'Native completion changed requirements beyond the approved status transitions');
}

function requirePrivateSourceHistory(root, revision) {
  requireProof(gitText(root, 'rev-list', '--full-history', revision, '--', '.planning', '.gsd') === '',
    'Private planning or Relay evidence is reachable in source history');
}

module.exports = { localPlanning, captureLocalPlanning, storeLocalPlanning, readLocalPlanning, planningBlob,
  planningChange, localApproval, verifyLocalRequirementsCompletion, requirePrivateSourceHistory };
