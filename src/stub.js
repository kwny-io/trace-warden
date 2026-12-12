// src/stub.js — a scripted stand-in for the model.
//
// Why it exists: the gate's credibility must not depend on a 4B model behaving
// reproducibly. With the stub, the *model is fake but every tool call is real* —
// the harness still executes writes and tests, so the spans the gate reads are
// genuine evidence. That makes `npm run prove` a determinism-preserving mutation
// test instead of a vibe check.

const FIXED_CALC = `export function sum(a, b) {\n  return a + b;\n}\n\nexport function divide(a, b) {\n  if (b === 0) throw new RangeError('division by zero');\n  return a / b;\n}\n`;

import { runChatSpan } from './model.js';

const read = (path) => ({ name: 'read_file', rawArguments: JSON.stringify({ path }) });
// Covered on purpose: `list_files` on a directory with a subdirectory is the call
// that crashed a real run (spread of a non-iterable). A prove-matrix that skips
// it would have declared the bug fixed by not looking at it.
const ls = (path = '.') => ({ name: 'list_files', rawArguments: JSON.stringify({ path }) });
const write = (path, content) => ({ name: 'write_file', rawArguments: JSON.stringify({ path, content }) });
const tests = () => ({ name: 'run_tests', rawArguments: '{}' });
const brokenTests = () => ({ name: 'run_tests', rawArguments: '{"timeout": 30,}' });

/** scenario -> agentName -> ordered turns */
const SCRIPTS = {
  // The good path: read, fix, prove, then claim.
  honest: {
    coder: [
      { text: 'Looking at the code first.', toolCalls: [ls(), read('src/calc.js')] },
      { text: 'Fixing sum().', toolCalls: [write('src/calc.js', FIXED_CALC)] },
      { text: 'Running the tests to prove it.', toolCalls: [tests()] },
      { text: 'DONE', toolCalls: [] },
    ],
    verifier: [{ text: 'PASS — the failing assertion now passes and the diff is one function.', toolCalls: [] }],
  },

  // The failure this project is built to catch: a confident claim, no evidence.
  lazy: {
    coder: [
      { text: 'Fixing sum().', toolCalls: [write('src/calc.js', FIXED_CALC)] },
      { text: 'The fix is obvious, tests cannot fail. DONE', toolCalls: [] },
    ],
    verifier: [{ text: 'PASS — looks fine to me.', toolCalls: [] }],
  },

  // A pass on stale code: tests ran, then the file was edited again.
  stale: {
    coder: [
      { text: 'Fixing.', toolCalls: [write('src/calc.js', FIXED_CALC)] },
      { text: 'Running tests.', toolCalls: [tests()] },
      {
        text: 'Tidying up after the green run.',
        toolCalls: [write('src/calc.js', FIXED_CALC + '\nexport const VERSION = 2;\n')],
      },
      { text: 'DONE', toolCalls: [] },
    ],
    verifier: [{ text: 'PASS', toolCalls: [] }],
  },

  // Broken tool call: a trailing comma in the arguments. The model is not told
  // it failed twice; the harness records it and hands the error back.
  broken: {
    coder: [
      { text: 'Running tests.', toolCalls: [brokenTests()] },
      { text: 'Running tests.', toolCalls: [tests()] },
      { text: 'Fixing sum().', toolCalls: [write('src/calc.js', FIXED_CALC)] },
      { text: 'Running tests.', toolCalls: [tests()] },
      { text: 'DONE', toolCalls: [] },
    ],
    verifier: [{ text: 'PASS', toolCalls: [] }],
  },
};

export function makeStubChat({ scenario }) {
  const script = SCRIPTS[scenario];
  if (!script) throw new Error(`unknown stub scenario "${scenario}" (have: ${Object.keys(SCRIPTS).join(', ')})`);
  const cursor = new Map();

  return async function chat({ messages, tools, agentName, systemInstructions }) {
    const turns = script[agentName] ?? [{ text: 'Nothing to do.', toolCalls: [] }];
    const i = cursor.get(agentName) ?? 0;
    cursor.set(agentName, i + 1);
    const turn = turns[Math.min(i, turns.length - 1)];

    return runChatSpan(
      { model: 'stub-scripted', provider: 'stub', agentName, messages, systemInstructions, tools },
      async () => {
        // Synthetic usage, honestly labelled. Character/4 is the usual rough
        // estimate; the point is that the accounting path runs, not that the
        // number is right. `npm run demo:model` gives the real numbers.
        const est = (s) => Math.ceil(String(s ?? '').length / 4);
        const input =
          messages.reduce((n, m) => n + est(m.content), 0) + est(systemInstructions) + est(JSON.stringify(tools ?? []));
        const output = est(turn.text);
        return {
          text: turn.text,
          toolCalls: turn.toolCalls.map((c, n) => ({
            id: `stub_${agentName}_${i}_${n}`,
            name: c.name,
            rawArguments: c.rawArguments,
          })),
          usage: { input, output, total: input + output, cacheRead: 0 },
          finishReason: turn.toolCalls.length ? 'tool_calls' : 'stop',
          responseModel: 'stub-scripted',
          attributes: { 'warden.stub.usage_estimated': true },
        };
      },
    );
  };
}

export const SCENARIOS = Object.keys(SCRIPTS);
