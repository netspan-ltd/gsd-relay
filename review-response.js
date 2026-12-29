'use strict';

const { hash, requireProof } = require('./review-wave.js');

const verdicts = ['PASS', 'CHANGES_REQUIRED'];
const statuses = ['RESOLVED', 'OPEN'];
const bindingFields = Object.freeze(['snapshot', 'tests', 'requirements', 'criteria']);
const version = '1';
const text = { type: 'string' };

function closed(properties) {
  return { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) };
}

function reviewResponseSchema() {
  return closed({
    version: { type: 'string', enum: [version] },
    ...Object.fromEntries(bindingFields.map((key) => [key, { ...text }])),
    verdict: { type: 'string', enum: [...verdicts] },
    findings: { type: 'array', items: { ...text } },
    dispositions: { type: 'array', items: closed({
      finding: { type: 'integer' }, status: { type: 'string', enum: [...statuses] }, rationale: { ...text },
    }) },
  });
}

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    hash(Object.keys(value).sort()) === hash([...fields].sort());
}

function boundedText(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function validateReviewResponse(response, bound, priorFindings) {
  const schema = reviewResponseSchema();
  requireProof(exactFields(response, schema.required) && response.version === version &&
    bindingFields.every((key) => typeof bound?.[key] === 'string' && /^[a-f0-9]{64}$/.test(bound[key]) &&
      response[key] === bound[key]) &&
    verdicts.includes(response.verdict) && Array.isArray(response.findings) && response.findings.length <= 16 &&
    response.findings.every((finding) => boundedText(finding, 512)) &&
    (response.verdict === 'PASS' ? response.findings.length === 0 : response.findings.length > 0),
  'Structured review response violates the bound review contract');
  requireProof(Array.isArray(priorFindings) && priorFindings.length <= 16 &&
    priorFindings.every((finding) => boundedText(finding, 512)) &&
    Array.isArray(response.dispositions) && response.dispositions.length === priorFindings.length &&
    response.dispositions.every((item, index) => exactFields(item, schema.properties.dispositions.items.required) &&
      item.finding === index + 1 && statuses.includes(item.status) && boundedText(item.rationale, 1024) &&
      (response.verdict !== 'PASS' || item.status === 'RESOLVED')),
  'Structured review requires one valid disposition for every approved prior finding');
  return response;
}

module.exports = { reviewResponseSchema, validateReviewResponse };
