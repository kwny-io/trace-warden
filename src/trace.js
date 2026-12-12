// src/trace.js — the evidence layer.
//
// Design rule: the gate must NEVER depend on a vendor. So every span is recorded
// twice: into local JSONL (always) and into Sentry (only when SENTRY_DSN is set).
// Deleting this module does not make the agent "work better" — it makes the gate
// blind, which is exactly what the demo has to prove.

import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const als = new AsyncLocalStorage();

export const run = {
  traceId: null,
  spans: [],
  outDir: null,
  sentry: null,
};

function hex(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(Math.random() * 16)];
  return s;
}

export async function initTrace(outDir, { dsn = process.env.SENTRY_DSN } = {}) {
  const capture = process.env.SENTRY_CAPTURE_PROMPTS !== '0';
  run.traceId = hex(32);
  run.outDir = outDir;
  run.spans = [];
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'trace.jsonl'), '');
  if (dsn) {
    try {
      const Sentry = await import('@sentry/node');
      Sentry.init({
        dsn,
        tracesSampleRate: 1.0,
        // Prompt/response capture is ON: the whole argument of this project is
        // that a claim is only as good as the context behind it, and a trace you
        // cannot read is not evidence. Set SENTRY_CAPTURE_PROMPTS=0 to opt out —
        // tool results contain file contents, which is the operator's call.
        dataCollection: { genAI: { inputs: capture, outputs: capture } },
      });
      Sentry.setConversationId(`run_${run.traceId}`);
      run.sentry = Sentry;
    } catch (err) {
      console.error(`[trace] SENTRY_DSN set but @sentry/node unavailable: ${err.message}`);
    }
  }
  return run.traceId;
}

/**
 * Wrap an async body in a span. The span is appended to the local record before
 * the body runs, so even a crashed span is evidence of an attempt.
 */
export async function withSpan({ op, name, attributes = {} }, body) {
  const parent = als.getStore();
  const span = {
    spanId: hex(16),
    parentSpanId: parent ? parent.spanId : null,
    op,
    name,
    attributes: { ...attributes },
    startTime: Date.now(),
    endTime: null,
    status: 'ok',
    errorType: null,
  };
  run.spans.push(span);

  const runBody = async (sentrySpan) => {
    try {
      return await als.run(span, () => body(span));
    } catch (err) {
      span.status = 'error';
      span.errorType = err?.constructor?.name ?? 'Error';
      span.attributes['error.type'] = span.errorType;
      span.attributes['error.message'] = String(err?.message ?? err).slice(0, 500);
      throw err;
    } finally {
      span.endTime = Date.now();
      if (sentrySpan) {
        sentrySpan.setAttributes(span.attributes);
        if (span.status === 'error') sentrySpan.setStatus({ code: 2, message: span.errorType });
      }
      appendFileSync(join(run.outDir, 'trace.jsonl'), JSON.stringify(span) + '\n');
    }
  };

  // Sentry's own startSpan keeps parentage for us: its AsyncLocalStorage nests
  // exactly like ours, so the UI shows model spans and tool spans as siblings
  // under the agent span instead of a flat list of orphans.
  if (run.sentry) {
    return await run.sentry.startSpan({ op, name, attributes }, (sentrySpan) => runBody(sentrySpan));
  }
  return runBody(null);
}

/** Set an attribute on the currently active span (mirrors Sentry's setAttribute). */
export function setAttrs(span, attributes) {
  for (const [k, v] of Object.entries(attributes)) {
    if (v === undefined || v === null) continue;
    span.attributes[k] = v;
  }
}

/** All spans recorded in this run, in completion order. */
export function spans() {
  return run.spans;
}

export function flush() {
  return run.sentry ? run.sentry.close(2000) : Promise.resolve(true);
}
