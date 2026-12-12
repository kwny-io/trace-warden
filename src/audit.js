// src/audit.js — turn the trace into the three things a human actually needs:
// what was claimed, what proved it, and where the tokens went.

const opCount = (spans, op) => spans.filter((s) => s.op === op).length;

export function summarize({ name, trace, gate, verifierVerdict, brokenCalls, events }) {
  const spans = trace.spans;
  const chats = spans.filter((s) => s.op === 'gen_ai.chat');
  const tools = spans.filter((s) => s.op === 'gen_ai.execute_tool');

  const inputTotal = chats.reduce((n, s) => n + (s.attributes['gen_ai.usage.input_tokens'] ?? 0), 0);
  const outputTotal = chats.reduce((n, s) => n + (s.attributes['gen_ai.usage.output_tokens'] ?? 0), 0);
  const cachedTotal = chats.reduce(
    (n, s) => n + (s.attributes['gen_ai.usage.cache_read.input_tokens'] ?? 0),
    0,
  );
  const lastInput = chats.at(-1)?.attributes['gen_ai.usage.input_tokens'] ?? 0;

  // How many times over the conversation was re-sent to the model. This is the
  // number that makes "the agent is slow and expensive" concrete instead of vague.
  const resendRatio = lastInput > 0 ? Number((inputTotal / lastInput).toFixed(2)) : null;

  return {
    name,
    traceId: trace.traceId,
    spans: {
      total: spans.length,
      invokeAgent: opCount(spans, 'gen_ai.invoke_agent'),
      chat: chats.length,
      executeTool: tools.length,
      errors: spans.filter((s) => s.status === 'error').length,
    },
    claim: {
      text: gate.claim.text,
      role: gate.claim.role,
      accepted: gate.ok,
      evidence: gate.evidence,
      missing: gate.missing,
    },
    verifier: { verdict: verifierVerdict },
    tokens: {
      modelCalls: chats.length,
      input: inputTotal,
      output: outputTotal,
      cacheRead: cachedTotal,
      resendRatio,
      note:
        resendRatio === null
          ? 'no provider token accounting (stub model)'
          : `the prompt was effectively re-sent ${resendRatio}x; cache_read covers ${cachedTotal} of ${inputTotal} input tokens`,
    },
    brokenToolCalls: brokenCalls,
    // A malformed call still costs one full model turn. That is the price of a
    // small model's JSON, and it belongs in the report rather than in a log file.
    brokenToolCallCost: {
      count: brokenCalls.length,
      reasons: [...new Set(brokenCalls.map((b) => b.reason))],
      callsWasted: brokenCalls.length,
    },
    timeline: spans.map((s) => ({
      t: s.startTime - (spans[0]?.startTime ?? s.startTime),
      ms: s.endTime ? s.endTime - s.startTime : null,
      op: s.op,
      name: s.name,
      agent: s.attributes['gen_ai.agent.name'],
      status: s.status,
    })),
    events,
  };
}
