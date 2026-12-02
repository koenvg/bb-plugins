import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import type { OutputSnapshot } from "./contract";
import { failureHistoryLimit } from "./contract";
import {
  graphSeconds,
  smoothSeconds,
  streamingSeconds,
  contributorSeconds,
  retainedSeconds,
} from "./timing";
import { InvalidReadResponseError } from "./invalid-read-response-error";

type ThreadId = string;
type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;
type ThreadMetadata = Pick<
  ThreadResponse,
  | "id"
  | "title"
  | "titleFallback"
  | "providerId"
  | "parentThreadId"
  | "visibility"
  | "archivedAt"
  | "deletedAt"
  | "status"
  | "createdAt"
  | "updatedAt"
>;
type Cursor =
  | { kind: "catch-up"; before: number | null; highest: number }
  | { kind: "ready"; after: number };
interface ThreadObservation {
  metadata: ThreadMetadata;
  cursor: Cursor;
  buckets: Map<number, number>;
  lastAt: number;
  retryAt: number;
  deleted: boolean;
  hint: { revision: number; highestSequence: number } | null;
  hintRevision: number;
  metadataRevision: number;
  nextVerifyAt: number;
  queuedEpoch: number | null;
  activated: number | null;
  liveContinuation: boolean;
  background: Set<"identity" | "continuation" | "verify">;
}
interface Discovery {
  archived: boolean;
  offset: number;
  seen: Set<ThreadId>;
  limited: boolean;
}
const types = ["item/agentMessage/delta", "item/reasoning/textDelta"] as const;
const maxThreads = 10_000;
const eventPageSize = 100;
const discoveryPageSize = 500;
const encoder = new TextEncoder();
const verificationInterval = 600_000;
interface Verification {
  members: ThreadObservation[];
  index: number;
  quota: number;
  nextSeedAt: number;
}

type FailureDiagnostic = OutputSnapshot["recentFailures"][number];
const compactMetadata = function compactMetadata(row: ThreadMetadata): ThreadMetadata {
  return {
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
    id: row.id,
    parentThreadId: row.parentThreadId,
    providerId: row.providerId.slice(0, 200),
    status: row.status,
    title: row.title?.slice(0, 200) ?? null,
    titleFallback: row.titleFallback?.slice(0, 200) ?? null,
    updatedAt: row.updatedAt,
    visibility: row.visibility,
  };
};

export class OutputCollector {
  private readonly threads = new Map<ThreadId, ThreadObservation>();
  private readonly live = new Set<ThreadId>();
  private readonly background = new Set<ThreadId>();
  private readonly missing = new Set<ThreadId>();
  private readonly readStarts: number[] = [];
  private laneChoice = 0;
  private readonly startedAt = Date.now();
  private readonly controller = new AbortController();
  private nextVerificationAt = this.startedAt + verificationInterval;
  private verification: Verification | null = null;
  private discovery: Discovery | null = {
    archived: false,
    limited: false,
    offset: 0,
    seen: new Set(),
  };
  private nextDiscoveryAt = 0;
  private discovered = false;
  private discoveryError = false;
  private capacityLimited = false;
  private reading = false;
  private stalled = false;
  private workEpoch = 0;
  private deletionVersion = 0;
  private readingId: ThreadId | null = null;
  private disposed = false;
  private running = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private endService: (() => void) | undefined;
  private totalBytes = 0;
  private deltas = 0;
  private failures = 0;
  private readonly recentFailures: FailureDiagnostic[] = [];

  private readonly api: () => Pick<PluginBbSdk["threads"], "list" | "get" | "events">;

  constructor(api: () => Pick<PluginBbSdk["threads"], "list" | "get" | "events">) {
    this.api = api;
  }

  observe(metadata: ThreadMetadata, sequence?: number): void {
    if (this.disposed) {
      return;
    }
    this.mergeMetadata(metadata, sequence);
  }

  private mergeMetadata(metadata: ThreadMetadata, sequence?: number): void {
    if (metadata.deletedAt !== null) {
      this.remove(metadata.id);
      return;
    }
    let observation = this.threads.get(metadata.id);
    const previous = observation?.metadata;
    const activate = !previous
      ? metadata.status === "active" ||
        metadata.status === "starting" ||
        metadata.createdAt >= this.startedAt ||
        metadata.updatedAt >= this.startedAt
      : metadata.updatedAt > previous.updatedAt ||
        (metadata.status !== previous.status &&
          (metadata.status === "active" || metadata.status === "starting"));
    if (observation?.deleted) {
      return;
    }
    if (!observation) {
      if (this.threads.size >= maxThreads) {
        this.capacityLimited = true;
        if (this.discovery) {
          this.discovery.limited = true;
        }
        return;
      }
      observation = {
        activated: null,
        background: new Set(),
        buckets: new Map(),
        cursor: { before: null, highest: 0, kind: "catch-up" },
        deleted: false,
        hint: null,
        hintRevision: 0,
        lastAt: 0,
        liveContinuation: false,
        metadata: compactMetadata(metadata),
        metadataRevision: 0,
        nextVerifyAt: this.startedAt + verificationInterval,
        queuedEpoch: null,
        retryAt: 0,
      };
      this.threads.set(metadata.id, observation);
    } else if (metadata.updatedAt >= observation.metadata.updatedAt) {
      observation.metadata = compactMetadata(metadata);
    }
    observation.metadataRevision += 1;
    this.discovery?.seen.add(metadata.id);
    this.missing.delete(metadata.id);
    observation.background.delete("identity");
    const cursor = observation.cursor;
    if (sequence !== undefined) {
      if (!Number.isSafeInteger(sequence) || sequence < 0) {
        return;
      }
      if (cursor.kind === "ready" && sequence <= cursor.after) {
        return;
      }
      observation.hintRevision += 1;
      observation.hint = {
        highestSequence: Math.max(sequence, observation.hint?.highestSequence ?? 0),
        revision: observation.hintRevision,
      };
    } else if (activate) {
      observation.activated = observation.metadataRevision;
      observation.background.add("continuation");
    }
    this.enqueue(observation);
  }

  remove(id: ThreadId): void {
    if (this.disposed) {
      return;
    }
    this.deletionVersion += 1;
    const observation = this.threads.get(id);
    if (observation) {
      observation.deleted = true;
      observation.buckets.clear();
      observation.queuedEpoch = null;
    }
    this.live.delete(id);
    this.background.delete(id);
    this.missing.delete(id);
  }

  run(signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted) {
      this.dispose();
      return Promise.resolve();
    }
    if (this.running) {
      throw new Error("Collector already running");
    }
    this.running = true;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    try {
      const abort = () => this.dispose();
      signal.addEventListener("abort", abort, { once: true });
      this.endService = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      this.timer = setInterval(() => {
        void this.work();
      }, 1000);
      void this.work();
    } catch (error) {
      reject(error);
    }
    return promise;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.controller.abort();
    clearInterval(this.timer);
    this.threads.clear();
    this.live.clear();
    this.background.clear();
    this.readStarts.length = 0;
    this.recentFailures.length = 0;
    this.missing.clear();
    this.discovery = null;
    this.verification = null;
    this.stalled = false;
    this.endService?.();
  }

  snapshot(): OutputSnapshot {
    if (this.disposed) {
      throw new Error("Collector disposed");
    }
    const at = Date.now();
    const lastSecond = Math.floor(at / 1000) - 1;
    const totals = new Map<number, number>();
    const contributors: OutputSnapshot["contributors"] = [];
    let threadsDiscovered = 0;
    let streamingThreads = 0;
    for (const observation of this.threads.values()) {
      if (observation.deleted) {
        continue;
      }
      threadsDiscovered += 1;
      let recentBytes = 0;
      let smoothBytes = 0;
      for (const [second, bytes] of observation.buckets) {
        if (second < lastSecond - (retainedSeconds - 1) || second > lastSecond + 6) {
          continue;
        }
        totals.set(second, (totals.get(second) ?? 0) + bytes);
        if (second > lastSecond - streamingSeconds && second <= lastSecond) {
          recentBytes += bytes;
        }
        if (second > lastSecond - smoothSeconds && second <= lastSecond) {
          smoothBytes += bytes;
        }
      }
      if (recentBytes > 0) {
        streamingThreads += 1;
      }
      if (observation.lastAt >= at - contributorSeconds * 1000 && observation.lastAt > 0) {
        const metadata = observation.metadata;
        contributors.push({
          archived: metadata.archivedAt !== null,
          hidden: metadata.visibility === "hidden",
          id: metadata.id,
          lastAt: observation.lastAt,
          parentThreadId: metadata.parentThreadId,
          providerId: metadata.providerId,
          rawBytesPerSecond: observation.buckets.get(lastSecond) ?? 0,
          smoothBytesPerSecond: smoothBytes / smoothSeconds,
          title: metadata.title || metadata.titleFallback || metadata.id,
        });
      }
    }
    const samples = Array.from({ length: graphSeconds }, (_, index) => {
      const second = lastSecond - (graphSeconds - 1) + index;
      let bytes = 0;
      for (let i = second - (smoothSeconds - 1); i <= second; i += 1) {
        bytes += totals.get(i) ?? 0;
      }
      return {
        rawBytesPerSecond: totals.get(second) ?? 0,
        second,
        smoothBytesPerSecond: bytes / smoothSeconds,
      };
    });
    const latest = samples[graphSeconds - 1];
    const backlog =
      this.live.size +
      this.background.size +
      (this.readingId !== null &&
      !this.live.has(this.readingId) &&
      !this.background.has(this.readingId)
        ? 1
        : 0);
    contributors.sort(
      (a, b) =>
        b.smoothBytesPerSecond - a.smoothBytesPerSecond ||
        b.lastAt - a.lastAt ||
        a.id.localeCompare(b.id),
    );
    return {
      at,
      backlog,
      capacityLimited: this.capacityLimited,
      contributors: contributors.slice(0, 10),
      coverage:
        this.discoveryError || this.capacityLimited
          ? "degraded"
          : !this.discovered
            ? "starting"
            : this.isBacklogDegraded()
              ? "degraded"
              : "live",
      deltas: this.deltas,
      failures: this.failures,
      rawBytesPerSecond: latest.rawBytesPerSecond,
      recentFailures: this.recentFailures.map((failure) => ({ ...failure })),
      samples,
      smoothBytesPerSecond: latest.smoothBytesPerSecond,
      startedAt: this.startedAt,
      streamingThreads,
      threadsDiscovered,
      totalBytes: this.totalBytes,
    };
  }

  private enqueue(observation: ThreadObservation): void {
    if (this.disposed || observation.deleted) {
      return;
    }
    const id = observation.metadata.id;
    if (observation.hint || observation.liveContinuation) {
      this.background.delete(id);
      this.live.add(id);
      observation.queuedEpoch ??= this.workEpoch;
    } else if (observation.background.size > 0) {
      this.live.delete(id);
      this.background.add(id);
      observation.queuedEpoch ??= this.workEpoch;
    } else {
      this.live.delete(id);
      this.background.delete(id);
      if (this.readingId !== id) {
        observation.queuedEpoch = null;
        observation.retryAt = 0;
      }
    }
  }

  private isObservationDegraded(id: ThreadId): boolean {
    const observation = this.threads.get(id);
    if (!observation || observation.deleted) {
      return false;
    }
    return (
      observation.retryAt > 0 ||
      (observation.queuedEpoch !== null && observation.queuedEpoch < this.workEpoch)
    );
  }

  private isBacklogDegraded(): boolean {
    if (this.stalled) {
      return true;
    }
    if (this.readingId !== null && this.isObservationDegraded(this.readingId)) {
      return true;
    }
    for (const id of this.live) {
      if (this.isObservationDegraded(id)) {
        return true;
      }
    }
    for (const id of this.background) {
      if (this.isObservationDegraded(id)) {
        return true;
      }
    }
    return false;
  }

  private takeEligible(lane: Set<ThreadId>): ThreadObservation | undefined {
    for (const id of lane) {
      const observation = this.threads.get(id);
      if (!observation || observation.deleted) {
        lane.delete(id);
        continue;
      }
      if (observation.retryAt > Date.now()) {
        continue;
      }
      lane.delete(id);
      return observation;
    }
    return undefined;
  }

  private seedVerification(): void {
    const now = Date.now();
    if (!this.verification && now >= this.nextVerificationAt) {
      const members: ThreadObservation[] = [];
      for (const observation of this.threads.values()) {
        if (!observation.deleted) {
          members.push(observation);
        }
      }
      this.nextVerificationAt = now + verificationInterval;
      this.verification = {
        index: 0,
        members,
        nextSeedAt: now,
        quota: Math.max(1, Math.ceil(members.length / 600)),
      };
    }
    const pass = this.verification;
    if (!pass || now < pass.nextSeedAt) {
      return;
    }
    for (let seeded = 0; seeded < pass.quota && pass.index < pass.members.length; seeded += 1) {
      const observation = pass.members[pass.index];
      pass.index += 1;
      if (
        observation.deleted ||
        this.threads.get(observation.metadata.id) !== observation ||
        observation.nextVerifyAt > now
      ) {
        continue;
      }
      observation.background.add("verify");
      this.enqueue(observation);
    }
    pass.nextSeedAt = now + 1000;
    if (pass.index === pass.members.length) {
      // Finish membership seeding, not all retries. A failed member cannot freeze a later pass.
      this.verification = null;
    }
  }

  private recordFailure(operation: FailureDiagnostic["operation"], error: unknown): void {
    const category: FailureDiagnostic["category"] =
      error instanceof InvalidReadResponseError
        ? "invalid-response"
        : error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : error instanceof Error && error.name === "AbortError"
            ? "aborted"
            : "read-error";
    this.failures += 1;
    if (this.recentFailures.length === failureHistoryLimit) {
      this.recentFailures.shift();
    }
    this.recentFailures.push({ at: Date.now(), category, operation });
  }

  private async work(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.reading) {
      this.stalled = true;
      return;
    }
    this.reading = true;
    this.stalled = false;
    try {
      this.seedVerification();
      const oldest = Math.floor(Date.now() / 1000) - retainedSeconds;
      for (const observation of this.threads.values()) {
        for (const second of observation.buckets.keys()) {
          if (second < oldest) {
            observation.buckets.delete(second);
          }
        }
      }
      if (!this.discovery && Date.now() >= this.nextDiscoveryAt) {
        this.discovery = { archived: false, limited: false, offset: 0, seen: new Set() };
      }
      let discoveryRead = false;
      let starts = 0;
      const readNext = async (): Promise<void> => {
        if (starts >= 20 || this.disposed) {
          return;
        }
        const now = Date.now();
        while (this.readStarts.length && this.readStarts[0] <= now - 1000) {
          this.readStarts.shift();
        }
        if (this.readStarts.length >= 20) {
          return;
        }
        const preferBackground = this.laneChoice === 4;
        const observation =
          this.takeEligible(preferBackground ? this.background : this.live) ??
          this.takeEligible(preferBackground ? this.live : this.background);
        if (!observation) {
          if (!discoveryRead && this.discovery) {
            discoveryRead = true;
            await this.discoverPage();
            return readNext();
          }
          return;
        }
        this.laneChoice = (this.laneChoice + 1) % 5;
        starts += 1;
        this.readStarts.push(Date.now());
        const id = observation.metadata.id;
        this.readingId = id;
        const operation = this.missing.has(id) ? "threads.get" : "threads.events.list";
        let stale = false;
        try {
          if (operation === "threads.get") {
            await this.confirmThread(observation);
          } else {
            await this.readPage(observation);
          }
        } catch (error) {
          stale = this.disposed || observation.deleted || this.threads.get(id) !== observation;
          if (!stale) {
            this.recordFailure(operation, error);
            observation.retryAt = Date.now() + 3000;
            this.enqueue(observation);
          }
        } finally {
          this.readingId = null;
          if (!this.live.has(id) && !this.background.has(id)) {
            observation.queuedEpoch = null;
            observation.retryAt = 0;
          }
        }
        if (!stale && starts >= 5 && !discoveryRead && this.discovery && !this.disposed) {
          discoveryRead = true;
          await this.discoverPage();
        }
        return readNext();
      };
      await readNext();
      if (!discoveryRead && this.discovery && !this.disposed) {
        await this.discoverPage();
      }
    } catch (error) {
      if (!this.disposed) {
        this.recordFailure("threads.list", error);
        this.discoveryError = true;
        this.discovery = null;
        this.nextDiscoveryAt = Date.now() + 3000;
      }
    } finally {
      this.workEpoch += 1;
      this.reading = false;
      this.stalled = false;
    }
  }

  private async discoverPage(): Promise<void> {
    const discovery = this.discovery;
    if (!discovery) {
      return;
    }
    const deletionVersion = this.deletionVersion;
    const rows = await this.api().list({
      archived: discovery.archived,
      includeHidden: true,
      limit: discoveryPageSize,
      offset: discovery.offset,
      signal: this.requestSignal(),
    });
    if (this.disposed) {
      return;
    }
    if (deletionVersion !== this.deletionVersion) {
      this.discoveryError = true;
      return;
    }
    if (rows.length > discoveryPageSize) {
      throw new InvalidReadResponseError("Oversized discovery page");
    }
    for (const row of rows) {
      this.mergeMetadata(row);
    }
    if (rows.length === discoveryPageSize) {
      discovery.offset += discoveryPageSize;
      if (discovery.offset > maxThreads) {
        throw new InvalidReadResponseError("Discovery pagination limit");
      }
      return;
    }
    if (!discovery.archived) {
      discovery.archived = true;
      discovery.offset = 0;
      return;
    }
    for (const [id, observation] of this.threads) {
      if (observation.deleted) {
        this.threads.delete(id);
        this.missing.delete(id);
        this.live.delete(id);
        this.background.delete(id);
      } else if (!discovery.seen.has(id)) {
        this.missing.add(id);
        observation.background.add("identity");
        this.enqueue(observation);
      }
    }
    this.capacityLimited = discovery.limited;
    this.discovery = null;
    this.discoveryError = false;
    this.discovered = true;
    this.nextDiscoveryAt = Date.now() + 30_000;
  }

  private async confirmThread(observation: ThreadObservation): Promise<void> {
    const id = observation.metadata.id;
    const revision = observation.metadataRevision;
    const metadata = await this.api().get({ signal: this.requestSignal(), threadId: id });
    if (this.disposed || observation.deleted || this.threads.get(id) !== observation) {
      return;
    }
    if (metadata.id !== id) {
      throw new InvalidReadResponseError("Unexpected thread identity");
    }
    if (!this.missing.has(id) || observation.metadataRevision !== revision) {
      this.enqueue(observation);
      return;
    }
    this.missing.delete(id);
    observation.background.delete("identity");
    if (metadata.deletedAt !== null) {
      this.remove(id);
      this.threads.delete(id);
    } else {
      this.mergeMetadata(metadata);
      observation.retryAt = 0;
      observation.background.add("continuation");
      this.enqueue(observation);
    }
  }

  private requestSignal(): AbortSignal {
    return AbortSignal.any([this.controller.signal, AbortSignal.timeout(5000)]);
  }

  private async readPage(observation: ThreadObservation): Promise<void> {
    const cursor = observation.cursor;
    const hintRevision = observation.hint?.revision;
    const activationRevision = observation.activated;
    const liveRead = observation.hint !== null || observation.liveContinuation;
    const rows = await this.api().events.list({
      limit: String(eventPageSize),
      order: cursor.kind === "ready" ? "asc" : "desc",
      ...(cursor.kind === "ready"
        ? { afterSeq: String(cursor.after) }
        : cursor.before !== null
          ? { beforeSeq: String(cursor.before) }
          : {}),
      signal: this.requestSignal(),
      threadId: observation.metadata.id,
      types,
    });
    if (
      this.disposed ||
      observation.deleted ||
      this.threads.get(observation.metadata.id) !== observation
    ) {
      return;
    }
    if (rows.length > eventPageSize) {
      throw new InvalidReadResponseError("Oversized event page");
    }
    let previous = cursor.kind === "ready" ? cursor.after : (cursor.before ?? Infinity);
    const events = rows.map((row) => {
      if (
        row.threadId !== observation.metadata.id ||
        !Number.isSafeInteger(row.seq) ||
        row.seq < 1 ||
        (cursor.kind === "ready" ? row.seq <= previous : row.seq >= previous) ||
        !Number.isFinite(row.createdAt) ||
        row.createdAt < 0 ||
        row.createdAt > Date.now() + 5000 ||
        (row.type !== types[0] && row.type !== types[1]) ||
        typeof row.data.delta !== "string"
      ) {
        throw new InvalidReadResponseError("Invalid output event page");
      }
      previous = row.seq;
      return { at: row.createdAt, bytes: encoder.encode(row.data.delta).byteLength, seq: row.seq };
    });
    const oldest = Math.floor(Date.now() / 1000) - retainedSeconds;
    for (const second of observation.buckets.keys()) {
      if (second < oldest) {
        observation.buckets.delete(second);
      }
    }
    for (const event of events) {
      if (event.at < this.startedAt) {
        continue;
      }
      const second = Math.floor(event.at / 1000);
      if (second >= oldest) {
        observation.buckets.set(second, (observation.buckets.get(second) ?? 0) + event.bytes);
      }
      this.totalBytes += event.bytes;
      this.deltas += 1;
      observation.lastAt = Math.max(observation.lastAt, event.at);
    }
    if (cursor.kind === "catch-up") {
      const highest = Math.max(cursor.highest, events[0]?.seq ?? 0);
      const lastEvent = events.at(-1);
      if (
        lastEvent &&
        events.length === eventPageSize &&
        events.some((event) => event.at >= this.startedAt)
      ) {
        observation.cursor = { before: lastEvent.seq, highest, kind: "catch-up" };
      } else {
        observation.cursor = { after: highest, kind: "ready" };
      }
      if (liveRead) {
        observation.liveContinuation = true;
      } else {
        observation.background.add("continuation");
      }
    } else {
      observation.cursor = { after: events.at(-1)?.seq ?? cursor.after, kind: "ready" };
      const full = events.length === eventPageSize;
      observation.liveContinuation = full && liveRead;
      if (full && !liveRead) {
        observation.background.add("continuation");
      }
      if (!full) {
        observation.background.delete("verify");
        if (observation.activated === activationRevision) {
          observation.background.delete("continuation");
          observation.activated = null;
        }
        observation.nextVerifyAt = Date.now() + verificationInterval;
      }
      const hint = observation.hint;
      if (
        hint &&
        (hint.highestSequence <= observation.cursor.after ||
          (!full && hint.revision === hintRevision))
      ) {
        observation.hint = null;
      }
    }
    observation.retryAt = 0;
    this.enqueue(observation);
  }
}
