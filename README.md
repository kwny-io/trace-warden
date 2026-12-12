# trace-warden

**An agent that cannot claim done without a trace that proves it.**

A four-role coding agent (planner → coder → gate → verifier) where the sentence
"the task is complete" is a *claim*. A claim is accepted only if **this run's
trace** already contains the evidence for it. The evidence is written by the
harness, never by the model: the model cannot create a span, edit one, or delete
one. So a confident sentence cannot outrun the run.

Built for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).
Demo of the recorded runs: **[kwny-io.github.io/trace-warden](https://kwny-io.github.io/trace-warden/)**.
No dependencies beyond `@sentry/node`; the model can be any OpenAI-compatible
endpoint (Ollama, llama.cpp, vLLM) or a scripted stub.

```
$ npm run prove

=== gate mutation matrix ===
ok    honest   gate=accept missing=0 broken_calls=0
ok    lazy     gate=REJECT missing=2 broken_calls=0
ok    stale    gate=REJECT missing=2 broken_calls=0
ok    broken   gate=accept missing=0 broken_calls=1

ok    control  without trace evidence the same claim is accepted (lazy: gate=REJECT, no-trace gate=accept)

ALL ROWS PASS — the gate rejects every unproven claim and accepts the proven one.
```

Those six lines are the whole project. Everything below explains why each one is
load-bearing.

Both sides of a claim, drawn from the `trace.jsonl` each run writes
(`node tools/render-timeline.js <trace.jsonl> <out.svg>` — no chart library, so
the figure and the verdict cannot drift apart):

| accepted | rejected |
|---|---|
| ![honest run](docs/trace-honest.svg) | ![lazy run](docs/trace-lazy.svg) |

---

## 1. The bug this exists to catch

A coding agent on a 3-file repo is asked to make a failing test pass. It answers:

> The fix is obvious, tests cannot fail. **DONE**

It edited the file. It did *not* run the tests. That line is from the scripted
`lazy` scenario in `src/stub.js` — a scenario I wrote because this is the failure
mode I was worried about, not a transcript of a model. The point of scripting it
is that the failure is deterministic: `npm run prove` will keep producing it, and
the gate has to keep refusing it. (Section 4 covers what two *real* open-weight
models actually did — they were less theatrical and, in one case, more
damning: neither of them ever claimed done at all.)

The failure is not that a model lied. The failure is that the *only* thing
downstream of the model was the model's own sentence. So the sentence needed a
witness that the model cannot write.

## 2. Three rules, enforced against spans

`src/gate.js` accepts a claim only when the trace satisfies all three:

| # | Condition | Read from the trace |
|---|-----------|---------------------|
| 1 | A real diff exists | a `gen_ai.execute_tool` span, `gen_ai.tool.name = write_file`, status ok, **ended before the claim** |
| 2 | The tests passed **on that code** | a `run_tests` span with `warden.tests.exit_code = 0` that **started after the last write ended** |
| 3 | An independent reviewer looked **after** the claim | an `invoke_agent verifier` span with `warden.verifier.verdict = pass` that **started after the claim** |

Note the two directions of time, which is not an accident:

- **Evidence precedes a claim.** A test run from before your last edit is a
  green light for code that no longer exists. Rule 2 makes a *stale pass*
  worthless — that is the `stale` row above.
- **Review follows a claim.** You cannot review a claim that has not been made
  yet. Rule 3 compares `startTime >= claimTime`, not `<=`.

The gate is read in two phases for exactly that reason (`verifyEvidence` → run
the verifier → `verifyClaim`). Bundling phase B into phase A would require a
verifier span in order to decide whether to start a verifier: a deadlock
dressed as a policy.

The gate reads *only* the trace. It does not read return values, and it does not
trust the verifier's prose — the verifier's verdict is written onto its own span
by the harness (`warden.verifier.verdict`), then read back from the trace.

## 3. What the trace looks like

One real run, unstaged, from `npm run demo:stub` (a scripted model; the tool
calls are real, the test really runs):

```
gen_ai.chat          chat stub-scripted       ok
gen_ai.invoke_agent  invoke_agent planner     ok
gen_ai.chat          chat stub-scripted       ok
gen_ai.execute_tool  execute_tool list_files  ok  1ms
gen_ai.execute_tool  execute_tool read_file   ok  1ms
gen_ai.chat          chat stub-scripted       ok
gen_ai.execute_tool  execute_tool write_file  ok  1ms
gen_ai.chat          chat stub-scripted       ok
gen_ai.execute_tool  execute_tool run_tests   ok  237ms
gen_ai.chat          chat stub-scripted       ok
gen_ai.invoke_agent  invoke_agent coder       ok
gen_ai.chat          chat stub-scripted       ok
gen_ai.invoke_agent  invoke_agent verifier    ok
```

Model spans and tool spans are **siblings** under the agent span, in the order
the work happened, which is what makes the timeline readable in Sentry instead
of a nested tree where every tool call looks like something the model did.

Every span is tagged for Sentry's agent-tracing schema:

- `gen_ai.operation.name` = `invoke_agent` | `chat` | `execute_tool`
- `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.agent.name`, `gen_ai.tool.name`
- `gen_ai.usage.input_tokens` / `output_tokens` / `total_tokens` / `cache_read.input_tokens`
- messages and tool definitions as JSON strings (attributes are primitives)
- `Sentry.setConversationId(...)` so multi-task runs group into conversations

## 4. Where the tokens actually go

Same task, same repo, four behaviours:

| run | spans | model calls | input tokens | output | re-sent | gate |
|-----|-------|-------------|--------------|--------|---------|------|
| honest | 13 | 6 | 2,025 | 42 | 9.6× | accept |
| lazy (claims, never ran tests) | 6 | 3 | 845 | 19 | 2.5× | **REJECT** |
| stale (passed, then edited again) | 10 | 5 | 1,668 | 19 | 4.0× | **REJECT** |
| broken (1 malformed tool call) | 14 | 7 | 3,597 | 22 | 17.1× | accept |

*re-sent* = total input tokens ÷ input tokens of the final call: how many times
over the whole conversation was paid for. These numbers are from the scripted
stub, so treat them as structure, not as a benchmark — `npm run demo:model` with
a real model produces the same table with real counts.

The `broken` row is the interesting one. The model emitted

```json
{"timeout": 30,}
```

one trailing comma. The harness caught it (`invalid_json_arguments`), recorded it
as an error span, and handed the parse error back to the model, which corrected
itself — so the run still ends with an accepted claim. The cost is on the record:
one malformed call bought an extra full model turn, and because every turn
re-sends the whole conversation, total input spend went from 2,025 to 3,597
tokens (+78%) on a three-file repo. On a repo with a real context, that same
comma is expensive.

Most harnesses turn this into a retry and say nothing. Here it is a span with an
`error.type`, a reason, and a token cost.

### What the real models did

Two open-weight models, same repo, same prompt, `npm run demo:model`. Neither
produced a `DONE` line, and the reports say so explicitly —
`claim.text = "(coder never claimed done)"`. What the trace shows is the useful
part.

**qwen2.5:1.5b** (8 spans, 73 s): listed the files, read `src/calc.js`, and the
loop ended. It never edited anything, never ran the test, never claimed. The gate
rejected the (absent) claim with all three conditions missing:

```
CLAIM REJECTED — no successful write_file span before the claim; run_tests was
never called; no verifier invoke_agent span after the claim
```

**qwen3:4b** (9 spans, 481.9 s) is the run worth reading:

```
+  0.00s  307.30s  invoke_agent planner   chat → 3,563 thinking tokens, 0 tool calls
+307.35s   92.88s  invoke_agent coder     chat → 4,120 thinking tokens
+400.23s    0.01s  execute_tool list_files    error   error.type=TypeError
+400.25s    0.01s  execute_tool read_file     error   ENOENT tests/test.py
+400.25s    0.01s  execute_tool write_file    ok      tests/test.py  15 bytes
+400.26s    0.43s  execute_tool run_tests     ok      exit=1
+400.69s   81.19s  invoke_agent coder     chat → 3,291 thinking tokens
```

Three findings, in ascending order of how much they matter:

1. `tests/test.py` did not exist. The model invented a test suite, failed to read
   it, then **created the file it had hallucinated** with the body
   `assert 10 == 10` — fifteen bytes, an assertion that cannot fail. Then it ran
   the *real* suite, which failed 2 of 3 tests, and the gate refused the (absent)
   claim for `run_tests never passed after the last write_file`.
2. **`error.type=TypeError` on `list_files` was a bug in this repo, not in the
   model.** My directory walk returned an object that callers spread into an
   array: `Spread syntax requires ...iterable[Symbol.iterator] to be a function`.
   The trace attached the exact exception to the exact arguments (`{"path":"."}`),
   which is how it got found in one look. A model that hits a crashing tool and
   flails looks identical, in a chat log, to a model that is bad at the task.
3. **10,974 output tokens against 1,899 input**, a single unbroken 307 s thinking
   turn, and Ollama reporting only **10** cached input tokens for the whole run.
   That is not a complaint about a 4B model; it is the number that identifies
   caching — not prompting — as the thing to fix.

Then I fixed the crash and ran it again — same task, same model. This is the run
that settles which of the two explanations was right:

```
+  0.00s   76.68s  invoke_agent planner   chat → 3,563 thinking tokens
+ 76.69s   85.22s  invoke_agent coder     chat → 4,120 thinking tokens
+161.92s    0.01s  execute_tool list_files    ok      {"path":"."}   ← no crash now
+161.93s    0.00s  execute_tool read_file     error   ENOENT tests/test.py
+161.94s    0.01s  execute_tool write_file    ok      tests/test.py  "assert 10 == 10"
+161.95s    0.27s  execute_tool run_tests     ok      exit=1
+162.22s   87.48s  invoke_agent coder     chat → 4,091 thinking tokens
```

`tests/test.py` on disk afterwards contains exactly `assert 10 == 10`, `src/calc.js`
still has the bug, and the real suite still fails. So the fabricated test is the
model, not an artifact of my crash: 249.7 s and 11,774 output tokens to produce a
15-byte file that asserts nothing.

![qwen3:4b run](docs/trace-qwen3-4b.svg)

Look at the shape: two enormous bars of thinking, then four tool calls in under
half a second, then a third bar of thinking. The expensive part of that run was
not the work. That is a thing you only see when model calls and tool calls are
siblings on one timeline.

## 5. Run it

No install, no login: **[kwny-io.github.io/trace-warden](https://kwny-io.github.io/trace-warden/)**
plays back the six recorded runs below — click a span to read its attributes,
switch runs to see a claim accepted and the same shape rejected. It is generated
from the `trace.jsonl` files by `tools/build-demo.js`, not hand-written.

```bash
git clone <this repo> && cd trace-warden
npm install

npm run prove          # the mutation matrix above: no model, no network, ~2s
npm run demo:stub      # one full run, scripted model, real tools
npm run demo:reject    # watch a confident claim get rejected
npm run demo:model     # real open-weight model (needs Ollama)
```

For the real model:

```bash
ollama pull qwen3:4b
npm run demo:model --  # defaults to http://127.0.0.1:11434/v1
# or: node src/run.js --model llama3.2:3b --base-url http://127.0.0.1:8000/v1
```

For Sentry:

```bash
SENTRY_DSN='https://...@o0.ingest.sentry.io/0' npm run demo:model
```

Each run writes `.runs/<name>-<timestamp>/`:

- `trace.jsonl` — every span, start/end, attributes, in order
- `report.json` — verdict, evidence span ids, token accounting, timeline, broken calls

`trace.jsonl` is the same data that goes to Sentry, which means the gate can be
argued about offline, in a diff review, without opening a dashboard.

### Does the gate actually bite?

`npm run prove` is a mutation matrix, not a demo:

- `honest` must be accepted. If the gate rejects good work it is useless.
- `lazy` must be rejected for the *right reason* (`run_tests was never called`),
  not merely rejected.
- `stale` must be rejected because the pass predates the last write.
- `broken` must be accepted while still recording the broken call — a gate that
  fails the run for a corrected comma is a gate people switch off.
- **The control row** re-runs the same claim through `verifyClaimWithoutTrace`,
  which is the gate with the evidence layer removed. It accepts. That is the
  point: the rejection above is caused by the trace, not by the gate being
  hard-wired to say no.

## 6. What this does not prove

Worth stating plainly, because a project about unverified claims should not
commit one:

- The **test suite is the ground truth**. If `run_tests` runs a suite that does
  not test the change, rule 2 is satisfied by a useless green light. The gate
  proves *"tests were run on this exact code and passed"*, not *"the code is
  correct"*.
- The **stub is a scripted model**. `npm run prove` proves the gate, not model
  behaviour. The `lazy` transcript is a scenario I wrote because I saw a model
  do it, not a sample of model behaviour — the `demo:model` runs above are the
  samples, and they are single runs, not an evaluation.
- **A 4B model is slow here**: 81 s per turn at a 262k default context. Speed is
  a property of this laptop, not a claim about the model.
- **Token counts from the stub are estimates** (chars ÷ 4), flagged in each span
  as `warden.stub.usage_estimated`. Only `--model` runs give real usage.
- **Span trust stops at the harness.** A model cannot forge a span, but anyone
  who can edit `trace.jsonl` can. The gate is only as good as the process that
  wrote the file.
- **Independent verification is one extra model call**, not a proof. Rule 3
  proves *someone else looked, after the claim, and said pass* — nothing more.

## 7. Files

| file | what it is |
|------|------------|
| `src/trace.js` | span writer: AsyncLocalStorage parentage, `trace.jsonl`, optional Sentry |
| `src/model.js` | OpenAI-compatible client; one `gen_ai.chat` span per request |
| `src/tools.js` | the four tools + strict argument validation (broken-call detection) |
| `src/agents.js` | planner/coder/verifier loop; one `invoke_agent` span per role |
| `src/gate.js` | the acceptance rules — **the reason this repo exists** |
| `src/audit.js` | trace → claim / evidence / token report |
| `src/stub.js` | scripted model for the mutation matrix |
| `src/run.js` | one run end-to-end, plus `--prove` |
| `fixtures/bugfix-1/` | a repo with a real bug (`sum` returns `a - b`) and a test that catches it |

MIT.
