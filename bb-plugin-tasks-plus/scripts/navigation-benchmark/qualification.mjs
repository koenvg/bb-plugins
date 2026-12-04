// Measurement evidence only. No application cache, task mutation or synthetic signal.
export const createWarmthLedger = function createWarmthLedger({ now, expectedRevisions }) {
  let epoch = 0;
  let nextRead = 0;
  const entries = new Map();
  const reads = [];
  const invalidations = [];
  const mutations = [];
  const errors = [];
  const messageTypes = {};
  const invalidate = function invalidate(reason, channel = null) {
    invalidations.push({ channel, epoch: (epoch += 1), reason, time: now() });
  };
  const inspect = function inspect(key) {
    const entry = entries.get(key);
    const current = Boolean(
      entry && entry.epoch === epoch && entry.revision === expectedRevisions[key],
    );
    return {
      classification: current ? "warm" : "cold",
      current,
      epoch,
      key,
      previsited: Boolean(entry),
      revision: entry?.revision ?? null,
    };
  };
  return {
    beginRead(key) {
      return { epoch, id: (nextRead += 1), key, startTime: now() };
    },
    confirm(token, revision) {
      const accepted = token.epoch === epoch && revision === expectedRevisions[token.key];
      reads.push({ ...token, accepted, endTime: now(), revision });
      if (revision !== expectedRevisions[token.key]) {
        errors.push({
          actual: revision,
          expected: expectedRevisions[token.key],
          key: token.key,
          reason: "Dataset revision changed.",
        });
      }
      // A stale completion is recorded, but cannot replace a newer current entry.
      const previous = entries.get(token.key);
      if (!previous || token.id >= previous.id) {
        entries.set(token.key, { epoch: accepted ? epoch : -1, id: token.id, revision });
      }
    },
    coverageError(reason) {
      errors.push({ reason, time: now() });
      invalidate("coverage-error");
    },
    export() {
      return {
        entries: Object.fromEntries([...entries].map(([key]) => [key, inspect(key)])),
        epoch,
        errors: [...errors],
        invalidations: [...invalidations],
        messageTypes: { ...messageTypes },
        mutations: [...mutations],
        reads: [...reads],
      };
    },
    failedRead(token, reason) {
      reads.push({ ...token, accepted: false, endTime: now(), reason });
    },
    inspect,
    invalidate,
    message(message) {
      const type = String(message?.type ?? "unknown");
      messageTypes[type] = (messageTypes[type] ?? 0) + 1;
      if (
        message?.type === "plugin-signal" &&
        message.pluginId === "tasks-plus" &&
        ["tasks:changed", "projects:changed", "threads:changed"].includes(message.channel)
      ) {
        invalidate("plugin-signal", message.channel);
      }
    },
    mutation(method) {
      mutations.push({ method, time: now() });
      invalidate("mutation-attempt");
    },
    qualify(before) {
      const after = inspect(before.key);
      const invalidatedDuringMovement = before.epoch !== epoch;
      return {
        ...before,
        classification:
          before.current && !invalidatedDuringMovement && after.current ? "warm" : "cold",
        currentAtEnd: after.current,
        epochAtEnd: epoch,
        invalidatedDuringMovement,
      };
    },
  };
};

const settled = function settled() {
  // Explicit undefined completion for promise chains.
};

export const installQualificationObservers = function installQualificationObservers(
  win,
  expectedRevisions,
) {
  const ledger = createWarmthLedger({ expectedRevisions, now: () => win.performance.now() });
  const OriginalSocket = win.WebSocket;
  const originalFetch = win.fetch;
  const pending = new Set();
  const cleanup = [];
  let disposed = false;
  let sockets = 0;
  const listen = function listen(target, name, listener) {
    target.addEventListener(name, listener, true);
    cleanup.push(() => target.removeEventListener?.(name, listener, true));
  };
  const onConnection = (name) => () => {
    if (!disposed) {
      ledger.invalidate(`connection-${name}`);
    }
  };
  class ObservedSocket extends OriginalSocket {
    constructor(...args) {
      super(...args);
      sockets += 1;
      for (const name of ["open", "close", "error"]) {
        listen(this, name, onConnection(name));
      }
      listen(this, "message", (event) => {
        if (disposed) {
          return;
        }
        try {
          ledger.message(JSON.parse(event.data));
        } catch {
          ledger.coverageError("Unparsed WebSocket frame.");
        }
      });
    }
  }
  const observedFetch = async function observedFetch(input, options) {
    const url = typeof input === "string" ? input : input.url;
    const method = url?.split("/api/v1/plugins/tasks-plus/rpc/")[1]?.split("?")[0];
    let token = null;
    if (method === "getTaskByKey") {
      try {
        const key = JSON.parse(options?.body).taskKey;
        if (Object.hasOwn(expectedRevisions, key)) {
          token = ledger.beginRead(key);
        }
      } catch {
        ledger.coverageError("Unparsed task lookup input.");
      }
    } else if (method && !/^(?:get|list|sidebar)/u.test(method)) {
      ledger.mutation(method);
    }
    let response;
    try {
      response = await originalFetch.call(this, input, options);
    } catch (error) {
      if (token && !disposed) {
        ledger.failedRead(token, "Fetch rejected.");
      }
      throw error;
    }
    if (token && !disposed) {
      const work = response
        .clone()
        .json()
        .then((body) => {
          if (disposed) {
            return settled();
          }
          if (response.ok && body.ok === true && body.result?.task?.key === token.key) {
            ledger.confirm(token, body.result.task.updatedAt);
          } else {
            ledger.failedRead(token, "Lookup did not confirm this task.");
          }
          return settled();
        })
        .catch(() => {
          if (!disposed) {
            ledger.coverageError("Unparsed lookup response.");
          }
        });
      pending.add(work);
      void work.finally(() => pending.delete(work));
    }
    return response;
  };
  win.WebSocket = ObservedSocket;
  win.fetch = observedFetch;
  listen(win, "offline", () => ledger.invalidate("offline"));
  listen(win, "online", () => ledger.invalidate("online"));
  listen(win, "pagehide", () => ledger.invalidate("pagehide"));
  listen(win.document, "click", (event) => {
    if (event.target?.closest?.('[aria-label="Refresh tasks"]')) {
      ledger.invalidate("manual-refresh");
    }
  });
  listen(win, "keydown", (event) => {
    if (
      event.key?.toLowerCase() === "r" &&
      !event.target?.closest?.('input,textarea,[contenteditable="true"]')
    ) {
      ledger.invalidate("possible-refresh-shortcut");
    }
  });
  return {
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const remove of cleanup) {
        remove();
      }
      if (win.fetch === observedFetch) {
        win.fetch = originalFetch;
      }
      if (win.WebSocket === ObservedSocket) {
        win.WebSocket = OriginalSocket;
      }
    },
    ledger,
    settle: () => Promise.all(pending),
    sockets: () => sockets,
  };
};
