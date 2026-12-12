#!/usr/bin/env node
// Renders a trace.jsonl into a static SVG waterfall.
//
// No chart library: the point is that the picture is generated from the same
// spans the gate reads, so the figure in the post and the verdict in report.json
// cannot drift apart.
import fs from 'node:fs';
import path from 'node:path';

const COLORS = {
  'gen_ai.invoke_agent': '#6e56cf',
  'gen_ai.chat': '#2f80ed',
  'gen_ai.execute_tool': '#0f9d58',
};
const ERROR = '#d92d20';

function parse(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

function label(s) {
  const a = s.attributes || {};
  if (s.name.startsWith('chat ')) return `${s.name}  out=${a['gen_ai.usage.output_tokens'] ?? '?'}`;
  if (s.name.startsWith('execute_tool')) {
    const bits = [];
    if (a['warden.tests.exit_code'] !== undefined) bits.push(`exit=${a['warden.tests.exit_code']}`);
    if (a['warden.broken_reason']) bits.push(a['warden.broken_reason']);
    if (a['error.type']) bits.push(a['error.type']);
    return bits.length ? `${s.name}  ${bits.join(' ')}` : s.name;
  }
  if (a['warden.verifier.verdict']) return `${s.name}  verdict=${a['warden.verifier.verdict']}`;
  return s.name;
}

function depth(spans) {
  // agents contain chats/tools; everything else is a leaf. Two levels is all
  // this project produces, and pretending otherwise would be a layout bug.
  const agents = spans.filter((s) => s.attributes?.['gen_ai.operation.name'] === 'invoke_agent');
  const parentOf = (s) => {
    let best = null;
    for (const a of agents) {
      if (a.spanId === s.spanId) continue;
      const inside = a.startTime <= s.startTime && a.endTime >= s.endTime;
      if (inside && (!best || a.endTime - a.startTime < best.endTime - best.startTime)) best = a;
    }
    return best;
  };
  return spans.map((s) => (s.attributes?.['gen_ai.operation.name'] === 'invoke_agent' ? 0 : parentOf(s) ? 1 : 0));
}

function render(file, { title, subtitle = '', width = 940 } = {}) {
  const spans = parse(file);
  const t0 = Math.min(...spans.map((s) => s.startTime));
  const t1 = Math.max(...spans.map((s) => s.endTime));
  const total = Math.max(t1 - t0, 1);

  const padL = 26;
  const labelW = 330;
  const padR = 22;
  const rowH = 24;
  const top = subtitle ? 66 : 48;
  const plotW = width - labelW - padR - padL;
  const height = top + spans.length * rowH + 34;
  const depths = depth(spans);

  const x = (t) => padL + labelW + ((t - t0) / total) * plotW;
  const secs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);

  const rows = spans.map((s, i) => {
    const y = top + i * rowH;
    const color = s.status === 'error' ? ERROR : COLORS[s.attributes?.['gen_ai.operation.name']] || '#8b8b8b';
    const x0 = x(s.startTime);
    const w = Math.max(x(s.endTime) - x0, 2.5);
    const indent = depths[i] * 14;
    return `  <g>
    <rect x="${x0.toFixed(1)}" y="${y + 6}" width="${w.toFixed(1)}" height="12" rx="2.5" fill="${color}"${s.status === 'error' ? ' fill-opacity="1"' : ' fill-opacity="0.9"'}/>
    <text x="${padL + indent}" y="${y + 16}" class="lbl"${depths[i] ? ' opacity="0.72"' : ''}>${esc(label(s))}</text>
    <text x="${(x0 + w + 6).toFixed(1)}" y="${y + 16}" class="dur">${esc(secs(s.endTime - s.startTime))}</text>
  </g>`;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-sans-serif, -apple-system, Segoe UI, Helvetica, Arial" role="img" aria-label="${esc(title)}">
  <style>
    .lbl { font-size: 12px; fill: #1f2328; }
    .dur { font-size: 11px; fill: #6b7280; }
    .h { font-size: 14px; font-weight: 600; fill: #1f2328; }
    .s { font-size: 11.5px; fill: #6b7280; }
    .ax { font-size: 10px; fill: #9ca3af; }
  </style>
  <rect width="${width}" height="${height}" fill="#ffffff"/>
  <text x="${padL}" y="24" class="h">${esc(title)}</text>
  ${subtitle ? `<text x="${padL}" y="42" class="s">${esc(subtitle)}</text>` : ''}
  <line x1="${padL + labelW}" y1="${top - 8}" x2="${padL + labelW}" y2="${top + spans.length * rowH + 2}" stroke="#e5e7eb"/>
  <line x1="${padL + labelW}" y1="${top + spans.length * rowH + 8}" x2="${padL + labelW + plotW}" y2="${top + spans.length * rowH + 8}" stroke="#d1d5db"/>
  <text x="${padL + labelW}" y="${top + spans.length * rowH + 22}" class="ax">0</text>
  <text x="${padL + labelW + plotW}" y="${top + spans.length * rowH + 22}" class="ax" text-anchor="end">${esc(secs(total))}</text>
${rows.join('\n')}
</svg>
`;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

const [, , input, output, ...rest] = process.argv;
if (!input || !output) {
  console.error('usage: node tools/render-timeline.js <trace.jsonl> <out.svg> [title]');
  process.exit(2);
}
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, render(input, { title: rest.join(' ') || path.basename(path.dirname(input)) }));
console.log(`wrote ${output}`);
