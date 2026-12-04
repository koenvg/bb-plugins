import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { visibleView, FRESH_MS, MAX_AGE_MS } from "../account/freshness.js";
import { abortable } from "../activity/activity-cancellation.js";
import { forEachSerial, whileAsync } from "../serial.js";
import { emptyActivity } from "../activity/activity-contract.js";
import {
  calendarReportSchema,
  calendarQuerySchema,
  calendarUnavailable,
  sameCalendarQuery,
} from "../history/calendar/calendar-contract.js";
import type { CalendarQuery, CalendarReport } from "../history/calendar/calendar-contract.js";
import {
  preparationSchema,
  preparationUnavailable,
} from "../history/report-preparation-contract.js";
import { dashboardObservationSchema, dashboardQuotaViewSchema } from "../quota/contract.js";
import { createReportCache } from "./report-cache.js";
import type { SummaryStorage } from "./report-cache.js";
import { MAX_MACHINES } from "./machines-contract.js";
import type { Machine, MachineAccounts, MachineReports } from "./machines-contract.js";

const noQuota = (reason: "host-offline" | "unsupported" | "identity-changed") => ({
  reason,
  snapshot: null,
  state: "unavailable" as const,
});
const proofSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const aliasPrefix = "machine-account-v1/";
export type AntigravityQuotaCallResult = { supported: true; quota: unknown } | { supported: false };
interface Dependencies {
  list: () => Promise<Machine[]>;
  get: (id: string) => Promise<Machine | null>;
  storage: SummaryStorage;
  observe: (
    id: string,
    input: { challenge: string; refresh: boolean; includeActivity: boolean },
    signal: AbortSignal,
  ) => Promise<unknown>;
  antigravity: (
    id: string,
    input: { refresh: boolean },
    signal: AbortSignal,
  ) => Promise<AntigravityQuotaCallResult>;
  report: (id: string, query: CalendarQuery, signal: AbortSignal) => Promise<unknown>;
  prepare: (id: string, signal: AbortSignal, refresh: boolean) => Promise<unknown>;
  now?: () => number;
}

const better = function better(
  next: { state: string; snapshot: { observedAt: string } | null },
  old: { state: string; snapshot: { observedAt: string } | null },
) {
  const rank = (value: typeof next) => {
    if (value.state === "fresh") {
      return 2;
    }
    return value.state === "stale" ? 1 : 0;
  };
  return (
    rank(next) > rank(old) ||
    (rank(next) === rank(old) &&
      Date.parse(next.snapshot?.observedAt ?? "") > Date.parse(old.snapshot?.observedAt ?? ""))
  );
};

const visibleActivity = function visibleActivity(
  activity: MachineAccounts["accounts"][number]["activity"],
  now: number,
) {
  const age = activity.snapshot ? now - Date.parse(activity.snapshot.observedAt) : 0;
  if (!Number.isFinite(age) || age < 0 || age >= MAX_AGE_MS) {
    return emptyActivity("expired");
  }
  if (age >= FRESH_MS && activity.state === "fresh") {
    return { ...activity, reason: "aged" as const, state: "stale" as const };
  }
  return activity;
};
const interleaveAccounts = (
  groups: Map<string, MachineAccounts["accounts"][number]>,
  antigravityByMachine: Map<string, MachineAccounts["accounts"][number]>,
) => {
  const accounts: MachineAccounts["accounts"] = [];
  for (const codex of groups.values()) {
    accounts.push(codex);
    for (const machineId of codex.machines) {
      const antigravity = antigravityByMachine.get(machineId);
      if (antigravity) {
        antigravityByMachine.delete(machineId);
        accounts.push(antigravity);
      }
    }
  }
  return accounts;
};
/** Owns enrollment, account correlation and persistent last-known summaries, never source history. */
export const createMachineCoordinator = function createMachineCoordinator(deps: Dependencies) {
  const lifetime = new AbortController();
  const cache = createReportCache(deps.storage, deps.now);
  const aliases = new Map<string, string>();
  const antigravitySeen = new Map<string, "inline" | "rpc">();
  const labels = new Map<string, string>();
  const revisions = new Map<string, number>();
  const mutations = new Map<string, number>();
  const blocked = new Set<string>();
  const revisionOf = (id: string) => revisions.get(id) ?? 0;
  const usable = (id: string, revision: number) =>
    !lifetime.signal.aborted &&
    revisionOf(id) === revision &&
    !mutations.has(id) &&
    !blocked.has(id);
  const verified = (id: string, deadline?: AbortSignal) => {
    const signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(3000),
      ...(deadline ? [deadline] : []),
    ]);
    if (signal.aborted) {
      return Promise.resolve(null);
    }
    return abortable(
      deps.get(id).catch(() => null),
      signal,
      null,
    );
  };
  let salt: Promise<string> | undefined;
  let persistentIdentity = true;
  const challenge = () =>
    (salt ??= (async () => {
      const fresh = randomBytes(32).toString("hex");
      try {
        const stored = proofSchema.safeParse(
          await deps.storage.get<unknown>(`${aliasPrefix}challenge`),
        );
        if (stored.success) {
          return stored.data;
        }
        await deps.storage.set(`${aliasPrefix}challenge`, fresh);
      } catch {
        persistentIdentity = false;
      }
      return fresh;
    })());
  const label = (proof: string) => {
    const cached = labels.get(proof);
    if (cached !== undefined) {
      return cached;
    }
    const next = `account-${randomUUID()}`;
    labels.set(proof, next);
    return next;
  };
  const catalog = async (savedOnly = false) => {
    lifetime.signal.throwIfAborted();
    const all = await abortable(
      deps.list(),
      AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)]),
      null,
    );
    if (!all) {
      throw new Error("Machine catalog unavailable");
    }
    lifetime.signal.throwIfAborted();
    const machines = all.slice(0, MAX_MACHINES);
    let persistence = true;
    // Removed enrollment must not survive in the summary cache or account associations.
    if (all.length <= MAX_MACHINES) {
      const ids = new Set(machines.map((machine) => machine.id));
      await cache.pruneMachines(ids).catch(() => {
        persistence = false;
      });
      if (!savedOnly) {
        for (const id of aliases.keys()) {
          if (!ids.has(id)) {
            aliases.delete(id);
          }
        }
        for (const id of antigravitySeen.keys()) {
          if (!ids.has(id)) {
            antigravitySeen.delete(id);
          }
        }
        try {
          const allKeys = await deps.storage.list(aliasPrefix);
          const staleKeys = allKeys.filter(
            (key) => key !== `${aliasPrefix}challenge` && !ids.has(key.slice(aliasPrefix.length)),
          );
          await forEachSerial(staleKeys, (key) => deps.storage.delete(key));
        } catch {
          /* Reads remain usable; report persistence is checked separately. */
        }
      }
    }
    return { machines, persistence, truncated: all.length > MAX_MACHINES };
  };
  const runOnMachine = function runOnMachine<T>(
    machine: Machine,
    work: (signal: AbortSignal) => Promise<T>,
    deadline?: AbortSignal,
    timeoutMs = 12_000,
  ): Promise<T | null> {
    if (machine.status !== "connected" || lifetime.signal.aborted || deadline?.aborted) {
      return Promise.resolve(null);
    }
    const signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(timeoutMs),
      ...(deadline ? [deadline] : []),
    ]);
    return abortable(
      (async () => {
        try {
          const before = await deps.get(machine.id);
          if (signal.aborted || before?.status !== "connected") {
            return null;
          }
          const raw = await work(signal);
          const after = await deps.get(machine.id);
          if (signal.aborted || after?.status !== "connected") {
            return null;
          }
          return raw;
        } catch {
          return null;
        }
      })(),
      signal,
      null,
    );
  };
  const onMachine = async function onMachine<T>(
    machine: Machine,
    schema: z.ZodType<T>,
    work: (signal: AbortSignal) => Promise<unknown>,
    deadline?: AbortSignal,
    timeoutMs = 12_000,
  ): Promise<T | null> {
    const raw = await runOnMachine(machine, work, deadline, timeoutMs);
    if (raw === null) {
      return null;
    }
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  };
  const batch = async function batch<T>(
    machines: Machine[],
    work: (machine: Machine) => Promise<T>,
  ): Promise<T[]> {
    const results: T[] = Array.from({ length: machines.length });
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, machines.length) }, () =>
        whileAsync(async () => {
          if (next >= machines.length || lifetime.signal.aborted) {
            return false;
          }
          const index = next;
          next += 1;
          results[index] = await work(machines[index]);
          return true;
        }),
      ),
    );
    lifetime.signal.throwIfAborted();
    return results;
  };
  const invalidate = async (hostId: string) => {
    revisions.set(hostId, revisionOf(hostId) + 1);
    blocked.add(hostId);
    await cache.remove(hostId);
    blocked.delete(hostId);
  };
  const recordAntigravityQuota = (
    antigravityByMachine: Map<string, MachineAccounts["accounts"][number]>,
    machine: Machine,
    quota: z.infer<typeof dashboardQuotaViewSchema> | null | undefined,
    source: "inline" | "rpc",
    now: number,
  ) => {
    if (quota === undefined) {
      return;
    }
    if (quota) {
      if (quota.snapshot !== null) {
        antigravitySeen.set(machine.id, source);
      }
      const omitUninstalled =
        quota.state === "unavailable" &&
        quota.reason === "runtime-unavailable" &&
        !antigravitySeen.has(machine.id);
      if (!omitUninstalled) {
        antigravityByMachine.set(machine.id, {
          activity: emptyActivity("unsupported"),
          identity: "local",
          key: `antigravity-${machine.id}`,
          machines: [machine.id],
          provider: "antigravity",
          quota: visibleView(quota, now),
        });
      }
      return;
    }
    if (antigravitySeen.get(machine.id) === source) {
      antigravityByMachine.set(machine.id, {
        activity: emptyActivity("unsupported"),
        identity: "local",
        key: `antigravity-${machine.id}`,
        machines: [machine.id],
        provider: "antigravity",
        quota: noQuota(machine.status === "connected" ? "unsupported" : "host-offline"),
      });
    }
  };
  return {
    async accounts(input: {
      refresh: boolean;
      includeActivity: boolean;
    }): Promise<MachineAccounts> {
      const { machines, truncated } = await catalog();
      const deadline = AbortSignal.timeout(25_000);
      const nonce = await challenge();
      const rows = await batch(machines, async (machine) => {
        const observation = await onMachine(
          machine,
          dashboardObservationSchema,
          (signal) => deps.observe(machine.id, { ...input, challenge: nonce }, signal),
          deadline,
        );
        let proof = observation?.proof ?? null;
        if (machine.status !== "connected") {
          proof = aliases.get(machine.id) ?? null;
          if (!proof && persistentIdentity) {
            try {
              proof =
                proofSchema.safeParse(await deps.storage.get<unknown>(aliasPrefix + machine.id))
                  .data ?? null;
            } catch {
              /* Unknown identity is explicit. */
            }
          }
        } else if (proof) {
          aliases.set(machine.id, proof);
          if (persistentIdentity) {
            await deps.storage.set(aliasPrefix + machine.id, proof).catch(() => null);
          }
        } else {
          aliases.delete(machine.id);
          await deps.storage.delete(aliasPrefix + machine.id).catch(() => null);
        }
        const current = await verified(machine.id, deadline);
        return current ? { machine: current, observation, proof } : null;
      });
      const groups = new Map<string, MachineAccounts["accounts"][number]>();
      const antigravityByMachine = new Map<string, MachineAccounts["accounts"][number]>();
      const now = deps.now?.() ?? Date.now();
      for (const { machine, proof, observation } of rows.filter((row) => row !== null)) {
        const key = proof ? label(proof) : `unknown-${machine.id}`;
        const quota = visibleView(
          observation?.quota ??
            noQuota(machine.status === "connected" ? "unsupported" : "host-offline"),
          now,
        );
        const activity = visibleActivity(
          observation?.activity ??
            emptyActivity(machine.status === "connected" ? "unsupported" : "host-offline"),
          now,
        );
        const old = groups.get(key);
        if (old) {
          old.machines.push(machine.id);
          // Account-wide feeds are observations, not quantities to sum across machines.
          if (better(quota, old.quota)) {
            old.quota = quota;
          }
          if (better(activity, old.activity)) {
            old.activity = activity;
          }
        } else {
          groups.set(key, {
            activity,
            identity: proof ? "verified" : "unknown",
            key,
            machines: [machine.id],
            provider: "codex",
            quota,
          });
        }

        recordAntigravityQuota(
          antigravityByMachine,
          machine,
          observation ? observation.antigravity : null,
          "inline",
          now,
        );
      }
      const accounts = interleaveAccounts(groups, antigravityByMachine);
      lifetime.signal.throwIfAborted();
      return {
        accounts,
        machines: rows.flatMap((row) => (row ? [row.machine] : [])),
        truncated: truncated || rows.some((row) => !row),
      };
    },
    async antigravityAccounts(input: { refresh: boolean }): Promise<MachineAccounts> {
      const { machines, truncated } = await catalog();
      const deadline = AbortSignal.timeout(35_000);
      const rows = await batch(machines, async (machine) => {
        const result = await runOnMachine(
          machine,
          (signal) => deps.antigravity(machine.id, input, signal),
          deadline,
          25_000,
        );
        const current = await verified(machine.id, deadline);
        return current ? { machine: current, result } : null;
      });
      const antigravityByMachine = new Map<string, MachineAccounts["accounts"][number]>();
      const now = deps.now?.() ?? Date.now();
      for (const { machine, result } of rows.filter((row) => row !== null)) {
        if (result && !result.supported) {
          continue;
        }
        const parsed = result ? dashboardQuotaViewSchema.safeParse(result.quota) : null;
        const quota = parsed?.success ? parsed.data : null;
        recordAntigravityQuota(antigravityByMachine, machine, quota, "rpc", now);
      }
      lifetime.signal.throwIfAborted();
      return {
        accounts: [...antigravityByMachine.values()],
        machines: rows.flatMap((row) => (row ? [row.machine] : [])),
        truncated: truncated || rows.some((row) => !row),
      };
    },
    dispose: () => lifetime.abort(),
    invalidate,
    async lastKnown(query: CalendarQuery): Promise<MachineReports> {
      const before = new Map(revisions);
      const { machines, truncated, persistence: retained } = await catalog(true);
      let persistence = retained;
      const rows = await batch(machines, async (machine) => {
        const revision = before.get(machine.id) ?? 0;
        let report: CalendarReport = calendarUnavailable("host-offline");
        let cached = false;
        if (blocked.has(machine.id)) {
          persistence = false;
        }
        if (usable(machine.id, revision)) {
          try {
            const previous = await cache.read(machine.id, query);
            if (previous) {
              report = previous;
              cached = true;
            }
          } catch {
            persistence = false;
          }
        }
        const current = await verified(machine.id);
        if (blocked.has(machine.id)) {
          persistence = false;
        }
        if (!usable(machine.id, revision)) {
          report = calendarUnavailable("selection-changed");
          cached = false;
        }
        return current
          ? { cached, machine: current, preparation: preparationUnavailable("unsupported"), report }
          : null;
      });
      for (const row of rows) {
        if (!row) {
          continue;
        }
        if (blocked.has(row.machine.id)) {
          persistence = false;
        }
        if (!usable(row.machine.id, before.get(row.machine.id) ?? 0)) {
          row.report = calendarUnavailable("selection-changed");
          row.cached = false;
        }
      }
      return {
        cache: persistence ? "saved" : "unavailable",
        machines: rows.filter((row) => row !== null),
        truncated: truncated || rows.some((row) => !row),
      };
    },
    async mutate<T>(hostId: string, work: () => Promise<T>): Promise<T> {
      mutations.set(hostId, (mutations.get(hostId) ?? 0) + 1);
      try {
        await invalidate(hostId);
        try {
          return await work();
        } finally {
          await invalidate(hostId);
        }
      } finally {
        const count = mutations.get(hostId);
        const remaining = count === undefined ? 0 : count - 1;
        if (remaining) {
          mutations.set(hostId, remaining);
        } else {
          mutations.delete(hostId);
        }
      }
    },
    async preparation(refresh: boolean) {
      const { machines } = await catalog();
      const deadline = AbortSignal.timeout(25_000);
      const rows = await batch(
        machines,
        async (machine) =>
          (await onMachine(
            machine,
            preparationSchema,
            (signal) => deps.prepare(machine.id, signal, refresh),
            deadline,
          )) ?? preparationUnavailable("host-offline"),
      );
      if (!rows.some((row) => row.state !== "unavailable")) {
        return preparationUnavailable("not-configured");
      }
      const progress = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      return {
        progress,
        state: rows.some((row) => row.state === "pending")
          ? ("pending" as const)
          : ("settled" as const),
      };
    },
    async reports(input: {
      query: CalendarQuery;
      prepare: boolean;
      refresh: boolean;
    }): Promise<MachineReports> {
      const { machines, truncated } = await catalog();
      let persistence = true;
      const deadline = AbortSignal.timeout(35_000);
      const reportRevisions = new Map<string, number>();
      const rows = await batch(machines, async (machine) => {
        let revision = revisionOf(machine.id);
        if (blocked.has(machine.id)) {
          persistence = false;
        }
        const admit = () => usable(machine.id, revision);
        const preparation = input.prepare
          ? ((await onMachine(
              machine,
              preparationSchema,
              (signal) => deps.prepare(machine.id, signal, input.refresh),
              deadline,
            )) ?? preparationUnavailable("host-offline"))
          : preparationUnavailable("unsupported");
        let report =
          (await onMachine(
            machine,
            calendarReportSchema,
            (signal) => deps.report(machine.id, input.query, signal),
            deadline,
            28_000,
          )) ??
          calendarUnavailable(machine.status === "connected" ? "unsupported" : "host-offline");
        let cached = false;
        if (!admit()) {
          report = calendarUnavailable("selection-changed");
        } else if (report.state !== "unavailable") {
          if (sameCalendarQuery(report.query, calendarQuerySchema.parse(input.query))) {
            await cache.save(machine.id, report, admit).catch(() => {
              persistence = false;
            });
          } else {
            report = calendarUnavailable("unsupported");
          }
        } else if (
          ["not-configured", "storage-incompatible", "range-unavailable"].includes(report.reason)
        ) {
          revision += 1;
          revisions.set(machine.id, revision);
          try {
            await (report.reason === "range-unavailable"
              ? cache.removeQuery(machine.id, input.query, admit)
              : cache.remove(machine.id, admit));
          } catch {
            persistence = false;
            blocked.add(machine.id);
          }
        } else {
          try {
            const previous = await cache.read(machine.id, input.query);
            if (previous) {
              report = previous;
              cached = true;
            }
          } catch {
            persistence = false;
          }
        }
        const current = await verified(machine.id);
        if (blocked.has(machine.id)) {
          persistence = false;
        }
        if (
          revisionOf(machine.id) !== revision ||
          mutations.has(machine.id) ||
          (blocked.has(machine.id) && report.state !== "unavailable")
        ) {
          report = calendarUnavailable("selection-changed");
          cached = false;
        }
        reportRevisions.set(machine.id, revision);
        return current ? { cached, machine: current, preparation, report } : null;
      });
      for (const row of rows) {
        if (!row) {
          continue;
        }
        if (blocked.has(row.machine.id)) {
          persistence = false;
        }
        if (
          !usable(row.machine.id, reportRevisions.get(row.machine.id) ?? -1) &&
          row.report.state !== "unavailable"
        ) {
          row.report = calendarUnavailable("selection-changed");
          row.cached = false;
        }
      }
      return {
        cache: persistence ? "saved" : "unavailable",
        machines: rows.filter((row) => row !== null),
        truncated: truncated || rows.some((row) => !row),
      };
    },
  };
};
