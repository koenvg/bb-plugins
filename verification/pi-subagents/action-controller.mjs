const systemClock = {
  cancel: (id) => clearTimeout(id),
  later: (fn, ms) => setTimeout(fn, ms),
  now: () => performance.now(),
};

/**
 * Run in a separate controller process, not in the model's tool-preparation path.
 * Callbacks use the existing owned public dispatch/stop routes. The receipt
 * validator must check canonical session/run/item identity and normal outcomes.
 * Timely cleanup is a controller result, never an installed acceptance claim.
 */
export const controlAction = async function controlAction({
  threadId,
  limitMs,
  stopReserveMs,
  dispatch,
  completion,
  acceptCompletion,
  stop,
  verifyAbsence,
  clock = systemClock,
}) {
  if (
    !/^thr_[a-z0-9]{1,64}$/u.test(threadId ?? "") ||
    !Number.isSafeInteger(limitMs) ||
    limitMs <= 0 ||
    limitMs > 2_147_483_647 ||
    !Number.isSafeInteger(stopReserveMs) ||
    stopReserveMs <= 0 ||
    stopReserveMs >= limitMs ||
    [dispatch, acceptCompletion, stop, verifyAbsence].some((fn) => typeof fn !== "function")
  ) {
    throw new Error("Invalid owned scope or action deadline");
  }
  const started = clock.now();
  const dispatchAbort = new AbortController();
  const cleanupAbort = new AbortController();
  let softTimer;
  let hardTimer;
  const cutoff = (() => {
    const { promise, resolve, reject } = Promise.withResolvers();
    try {
      softTimer = clock.later(() => resolve("deadline-stop"), limitMs - stopReserveMs);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();
  const hardLimit = (() => {
    const { promise, resolve, reject } = Promise.withResolvers();
    try {
      hardTimer = clock.later(() => {
        dispatchAbort.abort();
        cleanupAbort.abort();
        resolve({ cleanup: "deadline-exceeded", timelyCleanup: false });
      }, limitMs);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();
  const finished = Promise.all([
    Promise.resolve().then(() => dispatch({ signal: dispatchAbort.signal, threadId })),
    completion,
  ])
    .then(([, receipt]) => (acceptCompletion(receipt) === true ? "normal-completion" : "failed"))
    .catch(() => "failed");
  try {
    let outcome = await Promise.race([cutoff, finished]);
    // Promise ordering cannot restore time already used from the stop reserve.
    if (clock.now() - started >= limitMs - stopReserveMs) {
      outcome = "deadline-stop";
    }
    clock.cancel(softTimer);
    dispatchAbort.abort();
    const cleanup = (async () => {
      await stop({ reason: outcome, signal: cleanupAbort.signal, threadId });
      const absent = await verifyAbsence({ signal: cleanupAbort.signal, threadId });
      return {
        cleanup: absent === true ? "verified" : "absence-unproved",
        timelyCleanup: absent === true && clock.now() - started <= limitMs,
      };
    })().catch(() => ({ cleanup: "failed", timelyCleanup: false }));
    const result = await Promise.race([cleanup, hardLimit]);
    return {
      outcome,
      ...result,
      elapsedMs: clock.now() - started,
      passed: outcome === "normal-completion" && result.timelyCleanup,
    };
  } finally {
    clock.cancel(softTimer);
    clock.cancel(hardTimer);
    dispatchAbort.abort();
    cleanupAbort.abort();
  }
};
