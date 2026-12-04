import { test } from "node:test";
import assert from "node:assert/strict";
import { validateSweepTiming } from "./sweep-workflow.mjs";

const timing = () => ({
  armBudgetMs: 5000,
  childExpiryMs: 3_520_000,
  completionBudgetMs: 60_000,
  controlIdleByMs: 1_060_000,
  controlLimitMs: 2_400_000,
  controlReserveMs: 30_000,
  controlStartMs: 1_050_000,
  phaseDeadlineMs: 5_500_000,
  proofBudgetMs: 6000,
  signalLimitMs: 120_000,
  signalReserveMs: 30_000,
  targetLimitMs: 2_700_000,
  targetReserveMs: 30_000,
  targetStartMs: 1_000_000,
});

test("timing reserves a full idle threshold, sweep delay, proof, signal arm and completion", () => {
  assert.deepEqual(validateSweepTiming(timing()), {
    completionByMs: 3_231_000,
    controlCutoffMs: 3_420_000,
    latestSweepMs: 3_160_000,
    signalWriteByMs: 3_171_000,
    targetCutoffMs: 3_670_000,
  });
});

test("the recorded late control plan is rejected without extending target expiry", () => {
  const plan = timing();
  plan.targetStartMs = 1_791_202_866_712;
  plan.childExpiryMs = 1_791_205_386_712;
  plan.controlStartMs = 1_791_203_481_103;
  plan.controlIdleByMs = 1_791_203_489_317;
  plan.phaseDeadlineMs = 1_791_206_989_432;
  assert.throws(() => validateSweepTiming(plan), /INFEASIBLE_SWEEP_WINDOW/u);
});

const ownedScope = function ownedScope() {
  return {
    child: { pid: 702, start: "original-child" },
    controlDispatchAtMs: 1_050_000,
    controlIdleAtMs: 1_060_000,
    controlSessionId: "control-session",
    controlThreadId: "thr_control",
    daemonIdentity: "original-daemon",
    environmentId: "env_owned",
    expectedResult: "OWNED_SIGNAL_COMPLETED",
    generation: 1,
    itemId: "item-owned",
    ownedPids: [
      { pid: 701, start: "original-parent" },
      { pid: 702, start: "original-child" },
    ],
    ownerThreadId: "thr_owner",
    parent: { pid: 701, start: "original-parent" },
    providerSessionId: "pi_owned",
    runId: "run-owned",
    sessionId: "session-owned",
    targetIdleObservedAtMs: 1_040_000,
    targetThreadId: "thr_target",
  };
};

const proof = function proof(scope) {
  return {
    atMs: 3_200_000,
    coverageComplete: true,
    events: [
      { createdAt: 1_030_000, seq: 1, threadId: scope.targetThreadId, type: "turn/completed" },
      {
        createdAt: 3_190_000,
        data: {
          item: {
            familyId: "pi-subagents",
            id: scope.itemId,
            status: "pending",
            taskType: "local_subagent",
          },
          providerThreadId: scope.providerSessionId,
        },
        seq: 2,
        threadId: scope.targetThreadId,
        type: "item/backgroundTask/progress",
      },
      {
        createdAt: 3_190_001,
        data: {
          kind: "pi-subagents-provider/pi-subagents-view",
          payload: {
            availability: "available",
            rows: [
              {
                generation: scope.generation,
                kind: "subagent",
                runId: scope.runId,
                sessionId: scope.sessionId,
                source: "background",
                state: "running",
              },
            ],
          },
          providerThreadId: scope.providerSessionId,
        },
        seq: 3,
        threadId: scope.targetThreadId,
        type: "thread/extensionState/updated",
      },
    ],
    processes: [
      { args: "pi", pid: 701, ppid: 100, start: "original-parent" },
      { args: "node async-cfg-run-owned.json", pid: 702, ppid: 701, start: "original-child" },
    ],
  };
};

const setup = async function setup() {
  const { createSweepCoordinator } = await import("./sweep-workflow.mjs");
  const { createHash } = await import("node:crypto");
  const scope = ownedScope();
  const log = {
    msg: "Reaped idle provider sessions",
    sessions: [
      {
        environmentId: scope.environmentId,
        idleForMs: 1_887_056,
        providerId: "pi-subagents",
        threadId: scope.controlThreadId,
      },
    ],
    time: 3_160_000,
  };
  const raw = JSON.stringify(log);
  const release = { log, raw, source: { sha256: createHash("sha256").update(raw).digest("hex") } };
  const effects = { archives: [], armed: false, controlReceipts: [], signals: [], stops: 0 };
  const { promise: delivered, resolve: deliver } = Promise.withResolvers();
  const complete = {
    completionNoticeObserved: true,
    detailPersisted: true,
    generation: 1,
    itemId: scope.itemId,
    nativeSettlement: "completed",
    ownedResult: scope.expectedResult,
    parentResponse: "completed",
    parentResponseHasOwnedResult: true,
    runId: scope.runId,
    sessionId: scope.sessionId,
    threadId: scope.targetThreadId,
    type: "complete",
  };
  const ports = {
    archive: (threadId) => Promise.try(() => effects.archives.push(threadId)),
    armSignal: (plan) =>
      Promise.try(() => {
        effects.armed = true;
        return {
          deadlineMs: plan.deadlineMs,
          pid: 800,
          start: "independent-guard",
          stopAtMs: plan.stopAtMs,
          threadId: scope.targetThreadId,
          type: "armed",
        };
      }),
    authenticateRelease: () => Promise.try(() => scope.daemonIdentity),
    cleanup: () =>
      Promise.try(() => {
        effects.stops += 1;
      }),
    completeControl: (receipt) => Promise.try(() => effects.controlReceipts.push(receipt)),
    readClosed: () =>
      Promise.try(() => ({
        guardPidRows: "",
        pidRows: "",
        queue: [],
        thread: {
          archivedAt: null,
          createdAt: 1_000_000,
          deletedAt: null,
          id: scope.targetThreadId,
          parentThreadId: scope.ownerThreadId,
          providerId: "pi-subagents",
          status: "idle",
        },
      })),
    readTarget: () => Promise.try(() => proof(scope)),
    waitForCompletion: () => delivered,
    writeSignal: (_scope, signal, window) =>
      Promise.try(() => {
        if (signal.aborted || window.nowMs() >= window.deadlineMs) {
          throw new Error("SWEEP_SIGNAL_TOO_LATE");
        }
        assert.equal(effects.armed, true);
        effects.signals.push("owned fixture signal");
        deliver(complete);
      }),
  };
  const coordinator = (options = {}) =>
    createSweepCoordinator({ nowMs: 3_200_000, ports, scope, timing: timing(), ...options });
  return { complete, coordinator, effects, ports, release, scope };
};

test("a simulated authenticated sweep arms before one signal and stops the target only once", async () => {
  const f = await setup();
  const controller = f.coordinator();
  const result = await controller.run(f.release);
  assert.equal(result.passed, true);
  assert.deepEqual(f.effects.signals, ["owned fixture signal"]);
  assert.equal(f.effects.stops, 1);
  assert.equal(f.effects.controlReceipts[0].threadId, "thr_control");
  assert.equal(await controller.run(f.release), result);
  assert.equal(f.effects.stops, 1);
});

const stoppedClock = function stoppedClock() {
  let next = 0;
  let now = 0;
  const timers = new Map();
  return {
    advance: (ms) => {
      now += ms;
      for (const [id, t] of timers) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    cancel: (id) => timers.delete(id),
    jump: (ms) => {
      now += ms;
    },
    later: (fn, ms) => {
      next += 1;
      const id = next;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    now: () => now,
  };
};

test("late proof fails even if a timer callback is delayed, without writing a signal", async () => {
  const f = await setup();
  const clock = stoppedClock();
  f.ports.readTarget = () =>
    Promise.try(() => {
      clock.jump(6001);
      return proof(f.scope);
    });
  const result = await f.coordinator({ clock }).run(f.release);
  assert.equal(result.passed, false);
  assert.equal(result.failure, "SWEEP_PROOF_TIMEOUT");
  assert.deepEqual(f.effects.signals, []);
  assert.equal(f.effects.stops, 1);
});

test("adapter errors cannot publish private raw text in the failure category", async () => {
  const f = await setup();
  f.ports.authenticateRelease = () =>
    Promise.try(() => {
      throw new Error("PRIVATE token and local path");
    });
  const result = await f.coordinator().run(f.release);
  assert.equal(result.failure, "SWEEP_ADAPTER_FAILED");
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
});

for (const field of ["proofBudgetMs", "armBudgetMs", "completionBudgetMs"]) {
  test(`a zero ${field} does not waive a required operation budget`, () => {
    assert.throws(() => validateSweepTiming({ ...timing(), [field]: 0 }), /INVALID_SWEEP_TIMING/u);
  });
}

test("whole-queue empty and PID absence are recorded before archiving a fresh owned fixture", async () => {
  const f = await setup();
  const controller = f.coordinator();
  await controller.run(f.release);
  const audit = await controller.archive();
  assert.deepEqual(audit.queue, []);
  assert.equal(audit.thread.id, "thr_target");
  assert.deepEqual(f.effects.archives, ["thr_target"]);
  await controller.archive();
  assert.deepEqual(f.effects.archives, ["thr_target"]);
});

test("a new queued message after cleanup prevents archive, even though cleanup had passed", async () => {
  const f = await setup();
  const controller = f.coordinator();
  await controller.run(f.release);
  f.ports.readClosed = () =>
    Promise.resolve({
      pidRows: "",
      queue: [{ id: "unowned-message" }],
      thread: {
        archivedAt: null,
        createdAt: 1_000_000,
        deletedAt: null,
        id: "thr_target",
        parentThreadId: "thr_owner",
        providerId: "pi-subagents",
        status: "idle",
      },
    });
  await assert.rejects(controller.archive(), /PRE_ARCHIVE_ABSENCE_UNPROVED/u);
  assert.deepEqual(f.effects.archives, []);
});

for (const defect of [
  "gap",
  "changed-parent",
  "changed-child",
  "foreign-item",
  "stale-generation",
  "local-step-only",
  "extra-turn",
  "unavailable-view",
]) {
  test(`a ${defect} cannot write the owned signal`, async () => {
    const f = await setup();
    f.ports.readTarget = () =>
      Promise.try(() => {
        const s = proof(f.scope);
        if (defect === "gap") {
          s.events[1].seq = 9;
        }
        if (defect === "changed-parent") {
          s.processes[0].start = "replacement";
        }
        if (defect === "changed-child") {
          s.processes[1].args = "foreign native run";
        }
        if (defect === "foreign-item") {
          s.events[1].data.item.id = "foreign-item";
        }
        if (defect === "stale-generation") {
          s.events[2].data.payload.rows[0].generation = 2;
        }
        if (defect === "local-step-only") {
          s.events[2].data.payload.rows[0].parentId = "some-root";
        }
        if (defect === "extra-turn") {
          s.events[0].type = "turn/started";
          s.events[0].createdAt = 1_050_001;
        }
        if (defect === "unavailable-view") {
          s.events[2].data.payload.availability = "unavailable";
        }
        return s;
      });
    const result = await f.coordinator().run(f.release);
    assert.equal(result.passed, false);
    assert.deepEqual(f.effects.signals, []);
    assert.equal(f.effects.stops, 1);
  });
}

test("an intended-result mismatch cannot turn a tool expiry into native success", async () => {
  const f = await setup();
  f.complete.ownedResult = "real expiry error";
  const result = await f.coordinator().run(f.release);
  assert.equal(result.passed, false);
});

test("a stalled signal guard is bounded by its own arm budget", async () => {
  const f = await setup();
  const clock = stoppedClock();
  let ready;
  const entered = (() => {
    const { promise, resolve } = Promise.withResolvers();
    ready = resolve;
    return promise;
  })();
  f.ports.armSignal = () => {
    ready();
    return Promise.withResolvers().promise;
  };
  const action = f.coordinator({ clock }).run(f.release);
  await entered;
  clock.advance(5000);
  const result = await action;
  assert.equal(result.passed, false);
  assert.equal(result.failure, "SIGNAL_ARM_TIMEOUT");
  assert.deepEqual(f.effects.signals, []);
});

test("incomplete source coverage cannot be replaced by a contiguous prefix", async () => {
  const f = await setup();
  f.ports.readTarget = () => Promise.try(() => ({ ...proof(f.scope), coverageComplete: false }));
  const result = await f.coordinator().run(f.release);
  assert.equal(result.passed, false);
  assert.deepEqual(f.effects.signals, []);
});

test("child expiry must leave the full normal-completion budget before target cutoff", () => {
  assert.throws(
    () => validateSweepTiming({ ...timing(), childExpiryMs: 3_660_000 }),
    /INFEASIBLE_SWEEP_WINDOW/u,
  );
});

test("a normal-looking result received before a signal cannot be treated as intended work", async () => {
  const f = await setup();
  f.ports.waitForCompletion = () => Promise.try(() => f.complete);
  const result = await f.coordinator().run(f.release);
  assert.equal(result.passed, false);
  assert.deepEqual(f.effects.signals, []);
});

test("temporary log append reaches the coordinator and writes only the new owned fixture file", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { default: path } = await import("node:path");
  const { openSweepLog } = await import("./sweep-log.mjs");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbp135-pipeline-"));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const file = path.join(directory, "host-daemon.13.log");
  const signalFile = path.join(directory, "owned.signal");
  fs.writeFileSync(file, "");
  const f = await setup();
  const oldWrite = f.ports.writeSignal;
  f.ports.writeSignal = (scope, signal, window) =>
    Promise.try(() => {
      if (signal.aborted || window.nowMs() >= window.deadlineMs) {
        throw new Error("SWEEP_SIGNAL_TOO_LATE");
      }
      fs.writeFileSync(signalFile, "owned-signal-nonce", { flag: "wx" });
      return oldWrite(scope, signal, window);
    });
  const observer = await openSweepLog({ afterMs: 0, directory, scope: f.scope, timeoutMs: 2000 });
  t.after(observer.close);
  const controller = f.coordinator();
  const action = observer.receipt.then(controller.run);
  fs.appendFileSync(file, `${f.release.raw}\n`);
  const result = await action;
  assert.equal(result.passed, true);
  assert.equal(fs.readFileSync(signalFile, "utf-8"), "owned-signal-nonce");
  const audit = await controller.archive();
  assert.deepEqual(audit.queue, []);
  assert.deepEqual(f.effects.archives, ["thr_target"]);
});

test("a still-running owned signal guard cannot pass cleanup or permit archive", async () => {
  const f = await setup();
  const old = f.ports.readClosed;
  f.ports.readClosed = async () => ({ ...(await old()), guardPidRows: "800 independent-guard" });
  const controller = f.coordinator();
  const result = await controller.run(f.release);
  assert.equal(result.passed, false);
  await assert.rejects(controller.archive(), /PRE_ARCHIVE_ABSENCE_UNPROVED/u);
  assert.deepEqual(f.effects.archives, []);
});

for (const reply of [undefined, null, false, {}, { pid: 800, type: "armed" }]) {
  test(`an invalid arm reply ${JSON.stringify(reply)} leaves guard absence unproved through archive`, async () => {
    const f = await setup();
    f.ports.armSignal = () => Promise.try(() => reply);
    const old = f.ports.readClosed;
    f.ports.readClosed = async () => {
      const snapshot = await old();
      delete snapshot.guardPidRows;
      return snapshot;
    };
    const controller = f.coordinator();
    const result = await controller.run(f.release);
    assert.equal(result.failure, "SIGNAL_GUARD_UNPROVED");
    assert.equal(result.cleanup, "absence-unproved");
    await assert.rejects(controller.archive(), /PRE_ARCHIVE_ABSENCE_UNPROVED/u);
    assert.deepEqual(f.effects.archives, []);
  });
}

test("an asynchronous write cannot create its signal after child expiry", async () => {
  const f = await setup();
  const clock = stoppedClock();
  const write = f.ports.writeSignal;
  let deadline;
  f.ports.writeSignal = (scope, signal, window) =>
    Promise.try(() => {
      deadline = window?.deadlineMs;
      clock.jump(2);
      if (signal.aborted || (window && window.nowMs() >= window.deadlineMs)) {
        throw new Error("SWEEP_SIGNAL_TOO_LATE");
      }
      return write(scope, signal, window);
    });
  const result = await f.coordinator({ clock, nowMs: 3_519_999 }).run(f.release);
  assert.equal(result.passed, false);
  assert.equal(result.failure, "SWEEP_SIGNAL_TOO_LATE");
  assert.equal(deadline, 3_520_000);
  assert.deepEqual(f.effects.signals, []);
});

test("signal creation also honours an action cutoff earlier than child expiry", async () => {
  const f = await setup();
  const clock = stoppedClock();
  const write = f.ports.writeSignal;
  let deadline;
  f.ports.writeSignal = (scope, signal, window) =>
    Promise.try(() => {
      deadline = window.deadlineMs;
      clock.jump(90_000);
      return write(scope, signal, window);
    });
  const result = await f.coordinator({ clock }).run(f.release);
  assert.equal(result.passed, false);
  assert.equal(deadline, 3_290_000);
  assert.deepEqual(f.effects.signals, []);
});

test("a stalled write is cancelled at child expiry instead of the longer action deadline", async () => {
  const f = await setup();
  const clock = stoppedClock();
  let ready;
  let writing;
  const entered = (() => {
    const { promise, resolve } = Promise.withResolvers();
    ready = resolve;
    return promise;
  })();
  f.ports.writeSignal = (_scope, signal) => {
    writing = signal;
    ready();
    return Promise.withResolvers().promise;
  };
  const action = f.coordinator({ clock, nowMs: 3_519_999 }).run(f.release);
  await entered;
  clock.advance(1);
  const result = await action;
  assert.equal(writing.aborted, true);
  assert.equal(result.failure, "SWEEP_SIGNAL_TOO_LATE");
  assert.equal(result.passed, false);
  assert.deepEqual(f.effects.signals, []);
});
