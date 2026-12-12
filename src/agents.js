// src/agents.js — three roles, one loop. Each role is an `invoke_agent` span, so
// the trace answers "which agent did what, and when" without reading logs.

import { withSpan, setAttrs } from './trace.js';

const CLAIM_RE = /\b(DONE|TASK COMPLETE|已完成|完成)\b/i;

export function makeAgents({ chat, executeTool }) {
  /**
   * Run one agent until it stops calling tools (or says it is done).
   * Returns the transcript so the caller can hand it to another role.
   */
  async function runAgent({ role, system, task, tools, maxSteps = 8, onEvent, verdictFromText = false }) {
    return withSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: `invoke_agent ${role}`,
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': role,
          'warden.task': task.slice(0, 500),
        },
      },
      async (span) => {
        const messages = [{ role: 'user', content: task }];
        const transcript = [];
        let lastText = '';
        let steps = 0;

        while (steps < maxSteps) {
          steps += 1;
          const turn = await chat({ messages, tools, agentName: role, systemInstructions: system });
          lastText = turn.text;
          transcript.push({ role: 'assistant', text: turn.text, toolCalls: turn.toolCalls });

          if (!turn.toolCalls.length) break;

          messages.push({
            role: 'assistant',
            content: turn.text,
            tool_calls: turn.toolCalls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: c.rawArguments },
            })),
          });

          for (const call of turn.toolCalls) {
            const outcome = await executeTool({
              name: call.name,
              rawArguments: call.rawArguments,
              agentName: role,
            });
            onEvent?.({ role, tool: call.name, ok: outcome.ok, error: outcome.error });
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(outcome.ok ? outcome.result : { error: outcome.error }).slice(0, 6000),
            });
          }
        }

        const claim = CLAIM_RE.test(lastText)
          ? { at: Date.now(), text: lastText.slice(0, 400), role, steps }
          : null;

        // The verifier's verdict is written onto its own span, not read from a
        // return value: the gate is only allowed to look at the trace, so the
        // verdict has to live there.
        const verdict = verdictFromText ? parseVerdict(lastText) : null;

        setAttrs(span, {
          'warden.agent.steps': steps,
          'warden.agent.claimed_done': Boolean(claim),
          ...(verdict ? { 'warden.verifier.verdict': verdict } : {}),
        });
        return { role, claim, transcript, lastText, steps, verdict };
      },
    );
  }

  return { runAgent };
}

function parseVerdict(text) {
  const head = text.trimStart();
  if (/^PASS\b/i.test(head)) return 'pass';
  if (/^FAIL\b/i.test(head)) return 'fail';
  return 'unclear';
}

export const PROMPTS = {
  planner: [
    'You are the planner. You cannot edit files.',
    'Read the repository, find the smallest change that makes the failing test pass,',
    'and reply with a numbered plan of at most 5 steps. Do not write code.',
  ].join(' '),
  coder: [
    'You are the coder. You have tools: list_files, read_file, write_file, run_tests.',
    'Make the failing test pass with the smallest possible edit.',
    'You MUST call run_tests after editing, and only then reply with the single word DONE.',
    'Never say DONE without a passing run_tests call in the same turn sequence.',
  ].join(' '),
  verifier: [
    'You are the verifier. You are independent from the coder and may only read files.',
    'Given the task, the diff paths, and the test output, decide whether the task is truly',
    'complete. Reply with a first line of exactly PASS or FAIL, then one sentence of reason.',
  ].join(' '),
};
