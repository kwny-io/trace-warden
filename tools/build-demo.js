#!/usr/bin/env node
// Builds docs/demo.json from the runs in .runs/ so the static demo page shows
// real recorded traces instead of hand-written sample data.
import fs from 'node:fs';
import path from 'node:path';

const RUNS = [
  ['prove-honest', 'honest', 'Scripted model, real tools. Everything the gate wants is in the trace.'],
  ['prove-lazy', 'lazy', 'Writes the fix, claims done, never runs the tests.'],
  ['prove-stale', 'stale', 'Tests passed, then the file was edited again, then the claim.'],
  ['prove-broken', 'broken', 'One malformed tool call, recovered from, still accepted.'],
  ['model-qwen2.5-1.5b', 'qwen2.5:1.5b', 'Real open-weight model. Read one file and stopped.'],
  ['model-qwen3-4b', 'qwen3:4b', 'Real open-weight model. 481s, a fabricated test, no claim.'],
  ['model-qwen3-4b-fixed', 'qwen3:4b (after the bug fix)', 'Same model, same task, harness bug fixed.'],
];

const KEEP = [
  'gen_ai.operation.name',
  'gen_ai.agent.name',
  'gen_ai.tool.name',
  'gen_ai.request.model',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
  'warden.tests.exit_code',
  'warden.broken_reason',
  'warden.verifier.verdict',
  'error.type',
  'error.message',
];

function trimAttrs(a = {}) {
  const out = {};
  for (const k of KEEP) {
    if (a[k] === undefined) continue;
    let v = a[k];
    if (typeof v === 'string' && v.length > 240) v = v.slice(0, 240) + '…';
    if (typeof v === 'object') v = JSON.stringify(v).slice(0, 240);
    out[k] = v;
  }
  return out;
}

const scenarios = [];
for (const [dir, name, note] of RUNS) {
  const traceFile = path.join('.runs', dir, 'trace.jsonl');
  const reportFile = path.join('.runs', dir, 'report.json');
  if (!fs.existsSync(traceFile) || !fs.existsSync(reportFile)) continue;
  const spans = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const t0 = Math.min(...spans.map((s) => s.startTime));
  const t1 = Math.max(...spans.map((s) => s.endTime));
  scenarios.push({
    name,
    note,
    source: `.runs/${dir}`,
    totalMs: Math.round(t1 - t0),
    claim: { text: report.claim.text, accepted: report.claim.accepted, missing: report.claim.missing || [] },
    verifier: report.verifier?.verdict ?? null,
    tokens: report.tokens,
    broken: report.brokenToolCalls || [],
    spans: spans.map((s) => ({
      name: s.name,
      op: s.attributes?.['gen_ai.operation.name'] || 'custom',
      status: s.status,
      parentId: s.parentSpanId || null,
      start: Math.round(s.startTime - t0),
      end: Math.round(s.endTime - t0),
      attrs: trimAttrs(s.attributes),
    })),
  });
}

fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/demo.json', JSON.stringify({ generated: new Date().toISOString(), scenarios }, null, 1));
console.log(`docs/demo.json — ${scenarios.length} scenarios: ${scenarios.map((s) => s.name).join(', ')}`);
