// src/model.js — OpenAI-compatible chat client (Ollama, llama.cpp, vLLM, or any
// hosted open-weight endpoint). One model request == one `gen_ai.chat` span,
// with the token accounting the Sentry agent-tracing schema expects.
//
// The span lives in `runChatSpan` so the stub model emits the exact same shape:
// a trace from `--stub` and a trace from a real model differ in token counts,
// not in structure. If they differed, the gate would be proven against a trace
// nobody actually produces.

import { withSpan, setAttrs } from './trace.js';

export function runChatSpan({ model, provider, agentName, messages, systemInstructions, tools }, body) {
  return withSpan(
    {
      op: 'gen_ai.chat',
      name: `chat ${model}`,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': provider,
        'gen_ai.request.model': model,
        'gen_ai.agent.name': agentName,
        'gen_ai.system_instructions': systemInstructions,
        // Complex values MUST be JSON strings: span attributes are primitives.
        'gen_ai.tool.definitions': tools?.length ? JSON.stringify(tools) : undefined,
        'gen_ai.input.messages': JSON.stringify(messages),
      },
    },
    async (span) => {
      const out = await body(span);
      setAttrs(span, {
        'gen_ai.response.model': out.responseModel ?? model,
        'gen_ai.response.id': out.responseId,
        'gen_ai.output.messages': JSON.stringify([
          { role: 'assistant', parts: [{ type: 'text', content: out.text ?? '' }] },
        ]),
        'gen_ai.response.finish_reasons': JSON.stringify([out.finishReason ?? 'unknown']),
        'gen_ai.usage.input_tokens': out.usage?.input ?? 0,
        'gen_ai.usage.output_tokens': out.usage?.output ?? 0,
        'gen_ai.usage.total_tokens': out.usage?.total ?? 0,
        // A cache read is a *subset* of input tokens, never added on top.
        'gen_ai.usage.cache_read.input_tokens': out.usage?.cacheRead,
        ...(out.attributes ?? {}),
      });
      return out;
    },
  );
}

export function makeClient({ baseUrl, model, apiKey = 'not-needed' }) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const provider = /localhost|127\.0\.0\.1/.test(baseUrl) ? 'ollama' : 'openai-compatible';

  return async function chat({ messages, tools, agentName, systemInstructions }) {
    return runChatSpan({ model, provider, agentName, messages, systemInstructions, tools }, async (span) => {
      const payload = {
        model,
        messages: systemInstructions
          ? [{ role: 'system', content: systemInstructions }, ...messages]
          : messages,
        tools: tools?.length ? tools : undefined,
        tool_choice: tools?.length ? 'auto' : undefined,
        temperature: 0,
        stream: false,
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const text = await res.text();
        span.setStatus?.({ code: 2, message: 'provider_error' });
        throw new Error(`provider ${res.status}: ${text.slice(0, 300)}`);
      }

      const json = await res.json();
      const choice = json.choices?.[0] ?? {};
      const message = choice.message ?? {};
      const usage = json.usage ?? {};

      return {
        text: message.content ?? '',
        toolCalls: (message.tool_calls ?? []).map((c) => ({
          id: c.id,
          name: c.function?.name,
          // Arguments arrive as a JSON *string*; a small model will break it.
          rawArguments: c.function?.arguments ?? '',
        })),
        usage: {
          input: usage.prompt_tokens ?? 0,
          output: usage.completion_tokens ?? 0,
          total: usage.total_tokens ?? 0,
          // Ollama reports prompt-token reuse for a warm prefix.
          cacheRead: usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens,
        },
        finishReason: choice.finish_reason ?? 'unknown',
        responseModel: json.model,
        responseId: json.id,
      };
    });
  };
}
