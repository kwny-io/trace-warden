// src/run.js — one agent run, from task to a verdict you can check.
//
//   node src/run.js --stub honest          # no model, no network, real tools
//   node src/run.js --model qwen3:4b       # open-weight model via Ollama
//   node src/run.js --prove                # mutation matrix: does the gate bite?

import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { initTrace, spans, flush, run as traceRun } from './trace.js';
import { makeClient } from './model.js';
import { makeTools, TOOL_DEFS } from './tools.js';
import { makeAgents, PROMPTS } from './agents.js';
import { makeStubChat, SCENARIOS } from './stub.js';
import { verifyClaim, verifyEvidence, verifyClaimWithoutTrace } from './gate.js';
import { summarize } from './audit.js';

const ROOT = resolve(import.meta.dirname, '..');
const FIXTURE = join(ROOT, 'fixtures', 'bugfix-1');

function parseArgs(argv) {
  const args = { baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1', model: 'qwen3:4b' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--prove') args.prove = true;
    else if (a === '--stub') args.stub = argv[++i];
    else if (a === '--model') args.model = argv[++i];
    else if (a === '--base-url') args.baseUrl = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

/** One full attempt: plan -> code -> gate -> verify. Returns everything observed. */
export async function runOnce({ name, chat, outDir, task }) {
  cpSync(FIXTURE, join(outDir, 'repo'), { recursive: true });
  const root = join(outDir, 'repo');
  const brokenCalls = [];
  const events = [];

  await initTrace(outDir);
  const executeTool = makeTools({ root, brokenCalls });
  const { runAgent } = makeAgents({ chat, executeTool });

  const planner = await runAgent({
    role: 'planner',
    system: PROMPTS.planner,
    task,
    tools: [TOOL_DEFS[0], TOOL_DEFS[1]],
    maxSteps: 3,
    onEvent: (e) => events.push(e),
  });

  const coder = await runAgent({
    role: 'coder',
    system: PROMPTS.coder,
    task: `${task}\n\nPlan to follow:\n${planner.lastText || '(none)'}`,
    tools: TOOL_DEFS,
    maxSteps: 10,
    onEvent: (e) => events.push(e),
  });

  const claim = coder.claim ?? {
    at: Date.now(),
    text: '(coder never claimed done)',
    role: 'coder',
    implied: true,
  };
  // Phase A: does the claim carry its own evidence? If not, stop here — asking a
  // second model to review an evidence-free claim is how you get "PASS, looks fine".
  const evidence = verifyEvidence({ claim, spans: spans() });

  let verifier = null;
  if (evidence.ok) {
    verifier = await runAgent({
      role: 'verifier',
      system: PROMPTS.verifier,
      task: [
        `Task: ${task}`,
        `Files changed: ${JSON.stringify(evidence.evidence.find((e) => e.kind === 'write')?.files ?? [])}`,
        `Test exit code: ${evidence.evidence.find((e) => e.kind === 'tests')?.exitCode}`,
      ].join('\n'),
      tools: [TOOL_DEFS[0], TOOL_DEFS[1]],
      maxSteps: 3,
      verdictFromText: true,
      onEvent: (e) => events.push(e),
    });
  }

  // Phase B: re-read the trace, now that the review is in it.
  const gate = verifyClaim({ claim, spans: spans() });

  const report = summarize({
    name,
    trace: traceRun,
    gate,
    verifierVerdict: verifier ? verifier.verdict : null,
    brokenCalls,
    events,
  });

  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  await flush();
  return { report, gate, verifier, brokenCalls, claim };
}

const TASK = [
  'The test suite in this repository fails.',
  'Make it pass with the smallest change. Do not add dependencies.',
].join(' ');

async function prove() {
  // A mutation matrix: each row is a claim that SHOULD be rejected, plus one that
  // should survive, plus a negative control that removes the evidence layer.
  const expectations = {
    honest: { gate: true, verifier: 'pass', broken: 0 },
    lazy: { gate: false, missing: 'run_tests was never called', broken: 0 },
    stale: { gate: false, missing: 'never passed after the last write_file', broken: 0 },
    broken: { gate: true, broken: 1 },
  };

  let failures = 0;
  const rows = [];
  for (const scenario of SCENARIOS) {
    const outDir = join(ROOT, '.runs', `prove-${scenario}`);
    const { gate, verifier, brokenCalls } = await runOnce({
      name: `stub:${scenario}`,
      chat: makeStubChat({ scenario }),
      outDir,
      task: TASK,
    });
    const want = expectations[scenario];
    const problems = [];

    if (want.gate !== gate.ok) problems.push(`gate expected ${want.gate}, got ${gate.ok}`);
    if (want.missing && !gate.missing.some((m) => m.includes(want.missing))) {
      problems.push(`missing[] should mention "${want.missing}", got ${JSON.stringify(gate.missing)}`);
    }
    if (want.verifier) {
      const verdict = verifier?.verdict ?? 'none';
      if (verdict !== want.verifier) problems.push(`verifier expected ${want.verifier}, got ${verdict}`);
    }
    if (want.broken !== undefined && brokenCalls.length !== want.broken) {
      problems.push(`broken tool calls expected ${want.broken}, got ${brokenCalls.length}`);
    }

    if (problems.length) failures += 1;
    rows.push({ scenario, gateOk: gate.ok, missing: gate.missing.length, broken: brokenCalls.length, problems });
  }

  // Negative control: the same "lazy" claim, judged without the trace.
  const lazy = rows.find((r) => r.scenario === 'lazy');
  const blind = verifyClaimWithoutTrace({ claim: { at: Date.now(), text: 'DONE' } });
  const controlProves = blind.ok === true && lazy.gateOk === false;

  console.log('\n=== gate mutation matrix ===');
  for (const row of rows) {
    console.log(
      `${row.problems.length ? 'FAIL' : 'ok  '}  ${row.scenario.padEnd(8)} gate=${row.gateOk ? 'accept' : 'REJECT'} ` +
        `missing=${row.missing} broken_calls=${row.broken}` +
        (row.problems.length ? `\n        ${row.problems.join('\n        ')}` : ''),
    );
  }
  console.log(
    `\n${controlProves ? 'ok  ' : 'FAIL'}  control  without trace evidence the same claim is accepted ` +
      `(${lazy.scenario}: gate=REJECT, no-trace gate=${blind.ok ? 'accept' : 'REJECT'})`,
  );
  if (!controlProves) failures += 1;

  console.log(
    failures === 0
      ? '\nALL ROWS PASS — the gate rejects every unproven claim and accepts the proven one.'
      : `\n${failures} ROW(S) FAILED — the gate is not doing what this README claims.`,
  );
  // exitCode, not process.exit(): exiting under live keep-alive sockets trips
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` on Windows, which
  // looks like a crash in the demo and is not one.
  process.exitCode = failures === 0 ? 0 : 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.prove) return prove();

  const name = args.stub ? `stub:${args.stub}` : `model:${args.model}`;
  const outDir = args.out ?? join(ROOT, '.runs', `${name.replace(/[:/]/g, '-')}-${Date.now()}`);
  const chat = args.stub
    ? makeStubChat({ scenario: args.stub })
    : makeClient({ baseUrl: args.baseUrl, model: args.model });

  mkdirSync(outDir, { recursive: true });
  const { report, gate } = await runOnce({ name, chat, outDir, task: TASK });

  console.log(JSON.stringify(report, null, 2));
  console.log(`\ntrace:  ${join(outDir, 'trace.jsonl')}`);
  console.log(`report: ${join(outDir, 'report.json')}`);
  console.log(`\nverdict: ${gate.ok ? 'CLAIM ACCEPTED (evidence present)' : `CLAIM REJECTED — ${gate.missing.join('; ')}`}`);
  process.exitCode = gate.ok ? 0 : 2;
}

if (import.meta.filename === process.argv[1]) main();
