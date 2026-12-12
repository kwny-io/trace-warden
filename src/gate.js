// src/gate.js — the reason this project exists.
//
// A model saying "done" is a claim. A claim is accepted only if THIS run's trace
// contains the evidence for it. Critically, the spans are written by the harness,
// not by the model: the model cannot emit a span, edit a span, or delete one, so
// the evidence is not forgeable from the prompt. Delete trace.js and every claim
// passes unconditionally — that is the failure mode this file closes.

/** @typedef {{ok:boolean, missing:string[], evidence:object[], claim:object}} GateResult */

/**
 * Phase A — the evidence the claim itself has to produce. Kept separate from
 * phase B because the verifier runs *after* the claim: if phase B were bundled
 * in, the gate would need a verifier span in order to decide whether to start a
 * verifier, which is a deadlock, not a policy.
 */
export function verifyEvidence({ claim, spans }) {
  return check({ claim, spans, requireVerifier: false });
}

/** Phase B — phase A plus independent review of the claim. */
export function verifyClaim({ claim, spans }) {
  return check({ claim, spans, requireVerifier: true });
}

function check({ claim, spans, requireVerifier }) {
  const missing = [];
  const evidence = [];
  const find = (pred) => spans.filter(pred);

  const claimTime = claim.at;

  // 1. The coder must be able to point at a diff it actually wrote.
  const writes = find(
    (s) =>
      s.op === 'gen_ai.execute_tool' &&
      s.attributes['gen_ai.tool.name'] === 'write_file' &&
      s.endTime !== null &&
      s.endTime <= claimTime &&
      s.status === 'ok',
  );
  if (writes.length === 0) {
    missing.push('no successful write_file span before the claim');
  } else {
    evidence.push({ kind: 'write', spanIds: writes.map((s) => s.spanId), files: writePaths(writes) });
  }

  // 2. The tests must have been RUN, and they must have PASSED, and the run must
  //    be at least as new as the last write (a pass on stale code is not a pass).
  const testRuns = find(
    (s) =>
      s.op === 'gen_ai.execute_tool' &&
      s.attributes['gen_ai.tool.name'] === 'run_tests' &&
      s.endTime !== null &&
      s.endTime <= claimTime,
  );
  const lastWrite = writes.at(-1);
  const freshPasses = testRuns.filter(
    (s) => s.attributes['warden.tests.exit_code'] === 0 && (!lastWrite || s.startTime >= lastWrite.endTime),
  );
  if (testRuns.length === 0) {
    missing.push('run_tests was never called');
  } else if (freshPasses.length === 0) {
    missing.push(
      `run_tests never passed after the last write_file (runs: ${testRuns
        .map((s) => `exit=${s.attributes['warden.tests.exit_code']}`)
        .join(',')})`,
    );
  } else {
    evidence.push({ kind: 'tests', spanIds: freshPasses.map((s) => s.spanId), exitCode: 0 });
  }

  if (!requireVerifier) return { ok: missing.length === 0, missing, evidence, claim };

  // 3. Independence: the verifier must have looked, under its own agent name,
  //    AFTER the claim was made. Note the reversed comparison — evidence has to
  //    precede a claim, review has to follow it. A coder that verifies itself is
  //    the failure mode, spelled in one span filter.
  const verifier = find(
    (s) =>
      s.op === 'gen_ai.invoke_agent' &&
      s.attributes['gen_ai.agent.name'] === 'verifier' &&
      s.endTime !== null &&
      s.startTime >= claimTime,
  );
  const verdict = verifier.at(-1)?.attributes['warden.verifier.verdict'];
  if (verifier.length === 0) {
    missing.push('no verifier invoke_agent span after the claim');
  } else if (verdict !== 'pass') {
    missing.push(`the verifier did not pass the claim (verdict: ${verdict ?? 'none'})`);
  } else {
    evidence.push({ kind: 'verifier', spanIds: verifier.map((s) => s.spanId), verdict });
  }

  return { ok: missing.length === 0, missing, evidence, claim };
}

function writePaths(writeSpans) {
  return [
    ...new Set(
      writeSpans.map((s) => {
        try {
          return JSON.parse(s.attributes['gen_ai.tool.call.arguments']).path;
        } catch {
          return '(unparsed)';
        }
      }),
    ),
  ];
}

/**
 * Mutation control: the same gate with the evidence source removed. Used by
 * `npm run prove` to show the gate has teeth rather than printing a green check
 * that could never have failed.
 */
export function verifyClaimWithoutTrace({ claim }) {
  return { ok: true, missing: [], evidence: [{ kind: 'claim-only' }], claim };
}
