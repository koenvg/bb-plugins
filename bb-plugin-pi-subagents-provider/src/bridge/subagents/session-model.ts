import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path2 from "node:path";
import { z } from "zod";
import { boundedValue } from "../../subagents-contract.js";
import type { Capture } from "../../subagents-contract.js";
import { resolvePiBridgeSessionDir } from "../session-paths.js";
import type { CaptureTarget } from "./capture.js";

const { basename, dirname, join, parse, relative, resolve, sep } = path2;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const text = z.string().min(1).max(4096);
const factSchema = z.object({
  child: z
    .object({
      context: z.string().optional(),
      index: z.literal(0).optional(),
      sessionFile: text.optional(),
      sessionPath: text.optional(),
      success: z.boolean(),
    })
    .optional(),
  count: z.number().int().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  event: z.enum(["subagent:async-started", "subagent:async-complete"]),
  id: z.string().regex(uuid),
  mode: z.string(),
  owner: text,
  routeRootId: z.string().regex(uuid).optional(),
  sessionFile: text,
  sessionId: text,
  sessionRoot: text.optional(),
  state: z.string().optional(),
  success: z.boolean().optional(),
  timestamp: z.number().int().nonnegative().optional(),
  unsupported: z.boolean(),
});
type Fact = z.infer<typeof factSchema>;
type Ancestry = { path: string; stat: Stats }[];
interface Launch {
  start: string;
  root: string;
  file: string;
  headerId: string;
}
type SessionModelEvidence =
  | { state: "probing"; launch: Launch }
  | { state: "absent"; launch: Launch; ancestry: Ancestry }
  | {
      state: "ready";
      launch: Launch;
      ancestry: Ancestry;
      completion: string;
      endedAt: number;
      startedAt: number;
    }
  | { state: "rejected"; root?: string };

const nonnegative = z.number().finite().nonnegative();
const textBlock = z.object({ text: z.string(), type: z.literal("text") });
const imageBlock = z.object({ data: z.string(), mimeType: z.string(), type: z.literal("image") });
const thinkingBlock = z.object({ thinking: z.string(), type: z.literal("thinking") });
const toolBlock = z.object({
  arguments: z.record(z.string(), z.unknown()),
  id: text,
  name: text,
  type: z.literal("toolCall"),
});
const inputContent = z.union([z.string(), z.array(z.union([textBlock, imageBlock]))]);
const assistantContent = z.array(z.union([textBlock, thinkingBlock, toolBlock]));
const usageSchema = z.object({
  cacheRead: nonnegative,
  cacheWrite: nonnegative,
  cost: z.object({
    cacheRead: nonnegative,
    cacheWrite: nonnegative,
    input: nonnegative,
    output: nonnegative,
    total: nonnegative,
  }),
  input: nonnegative,
  output: nonnegative,
  totalTokens: nonnegative,
});
const assistantSchema = z.object({
  api: text,
  content: assistantContent,
  model: z.string().min(1).max(256),
  provider: z.string().min(1).max(160),
  role: z.literal("assistant"),
  stopReason: z.enum(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]),
  usage: usageSchema,
});
const messageSchema = z.discriminatedUnion("role", [
  assistantSchema,
  z.object({ content: z.union([z.string(), z.array(textBlock)]), role: z.literal("system") }),
  z.object({ content: inputContent, role: z.literal("user") }),
  z.object({
    content: z.array(z.union([textBlock, imageBlock])),
    isError: z.boolean(),
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    toolName: z.string(),
  }),
  z.object({
    content: inputContent,
    customType: z.string(),
    display: z.boolean(),
    role: z.literal("custom"),
  }),
  z.object({
    cancelled: z.boolean(),
    command: z.string(),
    output: z.string(),
    role: z.literal("bashExecution"),
    truncated: z.boolean(),
  }),
  z.object({
    role: z.literal("compactionSummary"),
    summary: z.string(),
    tokensBefore: nonnegative,
  }),
]);
const payloadSchemas = {
  compaction: z.object({
    firstKeptEntryId: z.string(),
    summary: z.string(),
    tokensBefore: nonnegative,
  }),
  context_edit: z.object({
    replacement: z.union([
      z.null(),
      z.object({ content: z.union([inputContent, assistantContent]) }),
    ]),
    targetId: z.string(),
  }),
  custom: z.object({ customType: z.string() }),
  custom_message: z.object({ content: inputContent, customType: z.string(), display: z.boolean() }),
  label: z.object({ label: z.string().optional(), targetId: z.string() }),
  message: z.object({ message: messageSchema }),
  model_change: z.object({ modelId: z.string(), provider: z.string() }),
  session_info: z.object({ name: z.string().optional() }),
  thinking_level_change: z.object({ thinkingLevel: z.string() }),
  usage: z.object({
    kind: z.string(),
    model: z.string(),
    provider: z.string(),
    usage: usageSchema,
  }),
};
const sameIdentity = function sameIdentity(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.mode === b.mode &&
    a.birthtimeMs === b.birthtimeMs
  );
};
const stable = function stable(a: Stats, b: Stats) {
  return (
    sameIdentity(a, b) &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
};
const secure = function secure(stat: Stats, owned: boolean) {
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    stat.isSymbolicLink() ||
    (stat.uid !== uid && (owned || stat.uid !== 0))
  ) {
    throw new Error("Untrusted owner");
  }
  // Shared root-owned sticky ancestors are allowed, never the bridge-owned subtree.
  if (
    stat.mode & 0o022 &&
    !(!owned && stat.uid === 0 && stat.isDirectory() && stat.mode & 0o1000)
  ) {
    throw new Error("Writable path");
  }
};
const ancestry = async function ancestry(
  path: string,
  base: string,
  check: () => void,
): Promise<Ancestry> {
  const paths: string[] = [];
  for (let p = path; ; p = dirname(p)) {
    paths.unshift(p);
    if (p === parse(p).root) {
      break;
    }
  }
  const result = await Array.fromAsync(paths, async (p) => {
    check();
    const stat = await lstat(p);
    check();
    secure(stat, p === base || p.startsWith(base + sep));
    if (!stat.isDirectory()) {
      throw new Error("Not a directory");
    }
    return { path: p, stat };
  });
  if ((await realpath(path)) !== path) {
    throw new Error("Noncanonical path");
  }
  check();
  return result;
};
const recheck = async function recheck(
  paths: Ancestry,
  check: () => void,
  unchanged: boolean,
  base?: string,
) {
  await Array.fromAsync(paths, async ({ path, stat }) => {
    check();
    const next = await lstat(path);
    check();
    const owned = base && (path === base || path.startsWith(base + sep));
    if (!(unchanged && owned ? stable(stat, next) : sameIdentity(stat, next))) {
      throw new Error("Changed ancestry");
    }
  });
};
type ReadySession = Extract<SessionModelEvidence, { state: "ready" }>;
type SessionEntry = Record<string, unknown>;

const sessionLines = function sessionLines(bytes: Buffer): string[] | undefined {
  if (bytes.at(-1) !== 10) {
    return;
  }
  const lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(bytes)
    .split("\n");
  lines.pop();
  const [header] = lines;
  if (
    header === undefined ||
    lines.length < 2 ||
    lines.length > 2048 ||
    Buffer.byteLength(header) > 4096
  ) {
    return;
  }
  return lines;
};

const readSessionEntry = function readSessionEntry(
  line: string,
): { entry: SessionEntry; at: number } | undefined {
  if (!line || Buffer.byteLength(line) > 64 * 1024) {
    return;
  }
  const entry: unknown = JSON.parse(line);
  if (
    !boundedValue(entry, 64 * 1024) ||
    !entry ||
    typeof entry !== "object" ||
    Array.isArray(entry)
  ) {
    return;
  }
  const record = entry as SessionEntry;
  const at =
    typeof record.timestamp === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(record.timestamp)
      ? Date.parse(record.timestamp)
      : Number.NaN;
  if (Number.isFinite(at)) {
    return { at, entry: record };
  }
};

const childSessionHeaderId = function childSessionHeaderId(
  entry: SessionEntry,
  headerId: string,
  parentFile: string,
) {
  if (
    entry.type === "session" &&
    entry.version === 3 &&
    typeof entry.id === "string" &&
    entry.id.trim() &&
    entry.id.length <= 160 &&
    entry.id !== headerId &&
    entry.parentSession === parentFile &&
    typeof entry.cwd === "string" &&
    entry.parentId === undefined
  ) {
    return entry.id;
  }
};

const admitSessionRecord = function admitSessionRecord(
  entry: SessionEntry,
  childHeaderId: string,
  previous: string | null,
  ids: Set<string>,
  editableIds: Set<string>,
): string | undefined {
  const { id, type } = entry;
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{1,160}$/u.test(id) ||
    ids.has(id) ||
    id === childHeaderId ||
    entry.parentId !== previous
  ) {
    return;
  }
  if (
    typeof type !== "string" ||
    !Object.hasOwn(payloadSchemas, type) ||
    !payloadSchemas[type as keyof typeof payloadSchemas].safeParse(entry).success
  ) {
    return;
  }
  if (type === "label" || type === "context_edit") {
    const target = entry.targetId as string;
    if (!ids.has(target) || (type === "context_edit" && !editableIds.has(target))) {
      return;
    }
  }
  if (type === "compaction") {
    const firstKept = entry.firstKeptEntryId as string;
    if (firstKept !== id && !ids.has(firstKept)) {
      return;
    }
  }
  if (
    type === "custom_message" ||
    (type === "message" &&
      ["user", "assistant", "toolResult", "custom"].includes(
        (entry.message as { role: string }).role,
      ))
  ) {
    editableIds.add(id);
  }
  ids.add(id);
  return id;
};

const validModelLabel = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

const resolveAssistantModel = function resolveAssistantModel(latest: SessionEntry | undefined) {
  if (
    !latest ||
    !["stop", "length", "toolUse"].includes(String(latest.stopReason)) ||
    latest.errorMessage !== undefined ||
    !Array.isArray(latest.content)
  ) {
    return;
  }
  if (!validModelLabel(latest.provider, 160) || !validModelLabel(latest.model, 256)) {
    return;
  }
  return { model: latest.model, provider: latest.provider };
};

const parseModel = function parseModel(
  bytes: Buffer,
  route: ReadySession,
  parentFile: string,
): Omit<NonNullable<Capture["resolvedModel"]>, "capturedAt"> | undefined {
  const lines = sessionLines(bytes);
  if (!lines) {
    return;
  }
  let previous: string | null = null;
  let timestamp = route.startedAt;
  let messageTimestamp = route.startedAt;
  const entries = lines.values();
  const headerLine = entries.next().value;
  const header = headerLine === undefined ? undefined : readSessionEntry(headerLine);
  if (!header || header.at < timestamp || header.at > route.endedAt) {
    return;
  }
  const childHeaderId = childSessionHeaderId(header.entry, route.launch.headerId, parentFile);
  if (!childHeaderId) {
    return;
  }
  timestamp = header.at;
  const ids = new Set<string>();
  const editableIds = new Set<string>();
  let latest: SessionEntry | undefined;
  for (const line of entries) {
    const record = readSessionEntry(line);
    if (!record || record.at < timestamp || record.at > route.endedAt) {
      return;
    }
    const { entry, at } = record;
    timestamp = at;
    const id: string | undefined = admitSessionRecord(
      entry,
      childHeaderId,
      previous,
      ids,
      editableIds,
    );
    if (!id) {
      return;
    }
    previous = id;
    if (entry.type === "message") {
      const message = entry.message as SessionEntry;
      const addedAt = message.timestamp;
      if (
        typeof addedAt !== "number" ||
        !Number.isSafeInteger(addedAt) ||
        addedAt < messageTimestamp ||
        addedAt > at
      ) {
        return;
      }
      messageTimestamp = addedAt;
      if (message.role === "assistant") {
        latest = message;
      }
    }
  }
  return resolveAssistantModel(latest);
};

const completionTiming = function completionTiming(fact: Fact, launch: Launch) {
  if (
    fact.unsupported ||
    (fact.routeRootId !== undefined && fact.routeRootId !== basename(launch.root)) ||
    fact.mode !== "single" ||
    fact.success !== true ||
    fact.state !== "complete" ||
    fact.count !== 1 ||
    fact.child?.index !== 0 ||
    fact.child.context !== "fresh" ||
    fact.child.success !== true ||
    fact.child.sessionFile !== launch.file ||
    fact.child.sessionPath !== launch.file ||
    fact.timestamp === undefined ||
    fact.durationMs === undefined ||
    fact.durationMs > fact.timestamp ||
    fact.timestamp > Date.now() + 1000
  ) {
    return;
  }
  return { endedAt: fact.timestamp, startedAt: fact.timestamp - fact.durationMs };
};

export const createSessionModelReader = function createSessionModelReader(options: {
  parentFile: string;
  env: NodeJS.ProcessEnv;
  generation: number;
  current: () => boolean;
  context: () => Promise<unknown>;
}) {
  const base = resolvePiBridgeSessionDir({ env: options.env });
  const { parentFile } = options;
  const stem = parentFile.endsWith(".jsonl") ? parentFile.slice(0, -6) : "";
  const allowed = resolve(parentFile) === parentFile && dirname(parentFile) === base && !!stem;
  const records = new Map<string, SessionModelEvidence>();
  let saturated = false;
  let closed = false;
  let busy = false;
  let headerId: string | undefined;
  const current = () => !closed && options.current();
  const rejection = (record?: SessionModelEvidence): SessionModelEvidence => ({
    root: record && (record.state === "rejected" ? record.root : record.launch.root),
    state: "rejected",
  });
  const put = function put(id: string, record: SessionModelEvidence) {
    let bytes = Buffer.byteLength(JSON.stringify([id, record]));
    for (const [key, value] of records) {
      if (key !== id) {
        bytes += Buffer.byteLength(JSON.stringify([key, value]));
      }
    }
    if (bytes > 64 * 1024) {
      saturated = true;
      if (records.has(id)) {
        records.set(id, rejection(records.get(id)));
      }
      return false;
    }
    records.set(id, record);
    return true;
  };
  const reject = (id: string) => put(id, rejection(records.get(id)));
  const rejectAll = () => {
    for (const id of records.keys()) {
      reject(id);
    }
  };
  const hostRoot = (root: string | undefined) =>
    root !== undefined &&
    dirname(root) === stem &&
    uuid.test(basename(root)) &&
    resolve(root) === root;
  const rootFromFile = (file: string | undefined) => {
    if (!file) {
      return;
    }
    const root = dirname(dirname(file));
    if (hostRoot(root) && file === join(root, "run-0", "session.jsonl")) {
      return root;
    }
  };

  const operation = async function operation<T>(
    work: (check: () => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (busy || !current() || signal?.aborted) {
      return;
    }
    busy = true;
    let expired = false;
    const deadline = performance.now() + 250;
    const check = () => {
      if (expired || performance.now() >= deadline || !current() || signal?.aborted) {
        throw new Error("Evidence no longer current");
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const physical = (async () => {
      try {
        check();
        const result = await work(check);
        check();
        return result;
      } catch {
        // Treat aborted or failed model probes as absent evidence.
      } finally {
        busy = false;
      }
    })();
    try {
      return await Promise.race([
        physical,
        (() => {
          const {
            promise,
            resolve: resolvePromise,
            reject: rejectPromise,
          } = Promise.withResolvers<undefined>();
          try {
            timer = setTimeout(() => {
              expired = true;
              resolvePromise(undefined);
            }, 250);
            timer.unref?.();
          } catch (setupError) {
            rejectPromise(setupError);
          }
          return promise;
        })(),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const readOwnedFact = function readOwnedFact(raw: unknown): Fact | undefined {
    if (!current() || !allowed) {
      return;
    }
    if (!boundedValue(raw, 16 * 1024)) {
      if (raw !== undefined) {
        rejectAll();
      }
      return;
    }
    const parsed = factSchema.safeParse(raw);
    if (!parsed.success) {
      if (raw !== undefined) {
        rejectAll();
      }
      return;
    }
    const fact: Fact = parsed.data;
    if (fact.sessionFile !== parentFile || fact.owner !== parentFile) {
      if (records.has(fact.id)) {
        reject(fact.id);
      }
      return;
    }
    if (headerId && headerId !== fact.sessionId) {
      rejectAll();
      return;
    }
    headerId = fact.sessionId;
    return fact;
  };

  const observedRoute = function observedRoute(
    fact: Fact,
  ): { root: string | undefined } | undefined {
    const originalRoot = rootFromFile(fact.child?.sessionFile);
    const normalizedRoot = rootFromFile(fact.child?.sessionPath);
    if (originalRoot && normalizedRoot && originalRoot !== normalizedRoot) {
      rejectAll();
      saturated = true;
      return;
    }
    let observedRoot = originalRoot ?? normalizedRoot;
    if (fact.event === "subagent:async-started") {
      observedRoot = hostRoot(fact.sessionRoot) ? fact.sessionRoot : undefined;
    }
    return { root: observedRoot };
  };

  const rejectRootPeers = function rejectRootPeers(
    root: string | undefined,
    exceptId?: string,
  ): boolean {
    let reused = false;
    for (const [id, record] of records) {
      if (
        id !== exceptId &&
        root &&
        (record.state === "rejected" ? record.root : record.launch.root) === root
      ) {
        reject(id);
        reused = true;
      }
    }
    return reused;
  };

  const updateRejectedRoute = function updateRejectedRoute(
    fact: Fact,
    previous: Extract<SessionModelEvidence, { state: "rejected" }>,
    observedRoot: string | undefined,
  ) {
    if (observedRoot && previous.root && previous.root !== observedRoot) {
      rejectAll();
      saturated = true;
    } else if (observedRoot) {
      put(fact.id, { root: observedRoot, state: "rejected" });
    } else if (fact.event === "subagent:async-started") {
      rejectAll();
    }
  };

  const beginProbe = function beginProbe(
    fact: Fact,
    signature: string,
    previous: Exclude<SessionModelEvidence, { state: "rejected" }> | undefined,
  ) {
    if (previous) {
      if (previous.launch.start !== signature) {
        reject(fact.id);
      }
      return;
    }
    const root = fact.sessionRoot;
    const executor = root && basename(root);
    const supported =
      root &&
      dirname(root) === stem &&
      executor &&
      uuid.test(executor) &&
      executor !== fact.id &&
      fact.routeRootId === executor &&
      fact.mode === "single" &&
      !fact.unsupported;
    const reused = rejectRootPeers(root);
    if (!supported) {
      rejectAll();
    }
    if (saturated || records.size >= 64) {
      saturated = true;
      return;
    }
    if (!put(fact.id, { root, state: "rejected" })) {
      return;
    }
    if (!supported || reused) {
      return;
    }
    const file = join(root, "run-0", "session.jsonl");
    const launch: Launch = { file, headerId: fact.sessionId, root, start: signature };
    const probing: SessionModelEvidence = { launch, state: "probing" };
    if (!put(fact.id, probing)) {
      return;
    }
    return probing;
  };

  const observeCompletion = function observeCompletion(
    fact: Fact,
    signature: string,
    previous: Exclude<SessionModelEvidence, { state: "rejected" }> | undefined,
    observedRoot: string | undefined,
  ) {
    if (!previous) {
      if (!saturated && records.size < 64) {
        put(fact.id, { root: observedRoot, state: "rejected" });
      } else {
        saturated = true;
      }
      return;
    }
    if (previous.state === "ready") {
      if (previous.completion !== signature) {
        reject(fact.id);
      }
      return;
    }
    if (previous.state !== "absent") {
      reject(fact.id);
      return;
    }
    const timing = completionTiming(fact, previous.launch);
    if (!timing) {
      reject(fact.id);
      return;
    }
    if (!put(fact.id, { ...previous, completion: signature, state: "ready", ...timing })) {
      return;
    }
    return fact.id;
  };

  return {
    dispose() {
      closed = true;
      rejectAll();
      records.clear();
    },
    async observe(raw: unknown): Promise<string | undefined> {
      const fact = readOwnedFact(raw);
      if (!fact) {
        return;
      }
      const signature = JSON.stringify(fact);
      const previous = records.get(fact.id);
      const route = observedRoute(fact);
      if (!route) {
        return;
      }
      if (fact.event === "subagent:async-complete" || previous?.state === "rejected") {
        rejectRootPeers(route.root, fact.id);
      }
      if (previous?.state === "rejected") {
        updateRejectedRoute(fact, previous, route.root);
        return;
      }
      if (fact.event !== "subagent:async-started") {
        return observeCompletion(fact, signature, previous, route.root);
      }
      const probing = beginProbe(fact, signature, previous);
      if (!probing) {
        return;
      }
      const { launch } = probing;
      const { root, file } = launch;
      const proof = await operation(async (check) => {
        const paths = await ancestry(root, base, check);
        {
          const stepItems = [join(root, "run-0"), file];
          const runStep = async (
            path: typeof stepItems extends Iterable<infer Item> ? Item : never,
          ) => {
            check();
            try {
              const stat = await lstat(path);
              check();
              secure(stat, true);
              if (path === file || !stat.isDirectory()) {
                return { kind: "return", value: undefined } as const;
              }
              paths.push({ path, stat });
            } catch (error) {
              check();
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                return { kind: "return", value: undefined } as const;
              }
              await recheck(paths, check, false);
              return { kind: "return", value: paths } as const;
            }
          };
          for await (const stepResult of (async function* pathProbes() {
            for (const stepInput of stepItems) {
              yield runStep(stepInput);
            }
          })()) {
            if (stepResult?.kind === "return") {
              return stepResult.value;
            }
          }
        }
      });
      if (records.get(fact.id) === probing) {
        put(
          fact.id,
          proof && current()
            ? { ancestry: proof, launch, state: "absent" }
            : { root, state: "rejected" },
        );
      }
    },
    async resolve(target: CaptureTarget, signal: AbortSignal): Promise<Capture["resolvedModel"]> {
      if (
        target.generation !== options.generation ||
        target.sessionFile !== parentFile ||
        target.sessionId !== headerId ||
        !(
          (target.kind === "subagent" && target.childId === undefined) ||
          (target.kind === "step" && target.childId === "step:0")
        )
      ) {
        return;
      }
      const route = records.get(target.asyncId);
      if (route?.state !== "ready") {
        return;
      }
      const matchesContext = (raw: unknown) => {
        if (!boundedValue(raw, 16 * 1024)) {
          return false;
        }
        const context = raw as {
          sessionId?: unknown;
          sessionFile?: unknown;
          guard?: unknown;
          command?: unknown;
        } | null;
        return (
          context?.sessionId === headerId &&
          context?.sessionFile === parentFile &&
          context?.guard === true &&
          context?.command === true
        );
      };

      const result = await operation(async (check) => {
        const valid = () => {
          check();
          if (records.get(target.asyncId) !== route) {
            throw new Error("Route invalidated");
          }
        };
        if (!matchesContext(await options.context())) {
          return;
        }
        valid();
        const rel = relative(base, route.launch.file);
        if (rel.startsWith("..") || rel.split(sep).length > 8) {
          return;
        }
        await recheck(route.ancestry, valid, false);
        const paths = await ancestry(dirname(route.launch.file), base, valid);
        const checked = await lstat(route.launch.file);
        valid();
        secure(checked, true);
        if (
          !checked.isFile() ||
          checked.nlink !== 1 ||
          checked.size < 1 ||
          checked.size > 512 * 1024
        ) {
          return;
        }
        if ((await realpath(route.launch.file)) !== route.launch.file) {
          return;
        }
        valid();
        const fd = await open(
          route.launch.file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          valid();
          const opened = await fd.stat();
          valid();
          if (!stable(checked, opened)) {
            return;
          }
          const bytes = Buffer.alloc(opened.size + 1);
          let used = 0;
          {
            const runStep = async () => {
              valid();
              const { bytesRead } = await fd.read(bytes, used, bytes.length - used, used);
              valid();
              if (!bytesRead) {
                return { kind: "break" } as const;
              }
              used += bytesRead;
            };
            for await (const stepResult of (async function* fileChunks() {
              while (used < bytes.length) {
                yield runStep();
              }
            })()) {
              if (stepResult?.kind === "break") {
                break;
              }
            }
          }
          if (used !== opened.size || !stable(opened, await fd.stat())) {
            return;
          }
          valid();
          await recheck(paths, valid, true, base);
          if (!stable(checked, await lstat(route.launch.file))) {
            return;
          }
          valid();
          const model = parseModel(bytes.subarray(0, used), route, parentFile);
          if (!model || !matchesContext(await options.context())) {
            return;
          }
          valid();
          await recheck(paths, valid, true, base);
          if (
            !stable(checked, await fd.stat()) ||
            !stable(checked, await lstat(route.launch.file))
          ) {
            return;
          }
          valid();
          return { ...model, capturedAt: Date.now() };
        } finally {
          await fd.close();
        }
      }, signal);
      if (current() && !signal.aborted && records.get(target.asyncId) === route) {
        return result;
      }
    },
  };
};
