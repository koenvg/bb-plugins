import assert from "node:assert/strict";
import test from "node:test";
import { assessSweepWitness } from "./sweep-witness.mjs";

const witness = () => ({
  controlDispatchAtMs: 2000,
  controlIdleAtMs: 3000,
  controlThreadId: "thr_control",
  environmentId: "env_owned",
  log: {
    msg: "Reaped idle provider sessions",
    sessions: [
      {
        environmentId: "env_owned",
        idleForMs: 1_801_000,
        providerId: "pi-subagents",
        threadId: "thr_control",
      },
    ],
    time: 1_804_000,
  },
  targetHadForegroundAfterControlDispatch: false,
  targetIdleObservedAtMs: 1000,
  targetObservation: {
    atMs: 1_804_001,
    childIdentityUnchanged: true,
    parentIdentityUnchanged: true,
    samePendingNativeItem: true,
  },
  targetThreadId: "thr_target",
  targetTurnCoverageComplete: true,
});

test("elapsed time and predicted cadence without a release log are not sweep proof", () => {
  const w = witness();
  w.log = null;
  assert.equal(assessSweepWitness(w).proved, false);
});

test("a receipt must identify the eligible owned control and unchanged protected target", () => {
  const cases = [
    (w) => {
      w.controlThreadId = w.targetThreadId;
    },
    (w) => {
      w.log.sessions[0].threadId = "thr_other";
    },
    (w) => {
      w.log.sessions[0].environmentId = "env_other";
    },
    (w) => {
      w.log.sessions[0].providerId = "pi";
    },
    (w) => {
      w.log.sessions[0].idleForMs = 1_799_999;
    },
    (w) => {
      w.controlDispatchAtMs = 999;
    },
    (w) => {
      w.targetHadForegroundAfterControlDispatch = true;
    },
    (w) => {
      w.targetTurnCoverageComplete = false;
    },
    (w) => {
      w.targetObservation.parentIdentityUnchanged = false;
    },
    (w) => {
      w.targetObservation.childIdentityUnchanged = false;
    },
    (w) => {
      w.targetObservation.samePendingNativeItem = false;
    },
    (w) => {
      w.targetObservation.atMs = w.log.time - 1;
    },
    (w) => {
      w.log.sessions.push({ ...w.log.sessions[0], threadId: w.targetThreadId });
    },
  ];
  for (const change of cases) {
    const w = witness();
    change(w);
    assert.equal(assessSweepWitness(w).proved, false);
  }
});

test("eligible control release with complete causal coverage is a sweep witness", () => {
  assert.equal(assessSweepWitness(witness()).proved, true);
});

test("malformed or unavailable sweep evidence fails closed", () => {
  for (const w of [null, {}, { log: { msg: "Reaped idle provider sessions", sessions: [] } }]) {
    assert.equal(assessSweepWitness(w).proved, false);
  }
});
