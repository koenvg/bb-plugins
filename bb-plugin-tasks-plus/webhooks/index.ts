import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { endpointId, scopeSchema, WEBHOOKS_CHANGED, WEBHOOK_NAME_MAX_LENGTH } from "./contract";
import type { DeliveryOutcome, EndpointSummary, WebhookScope } from "./contract";

export type { WebhookScope } from "./contract";
interface Endpoint {
  id: string;
  name?: string;
  scope: WebhookScope;
  url: string;
  authorization?: string;
}
interface EndpointDocument {
  version: 1;
  endpoints: Endpoint[];
}
interface CreatedTask {
  projectId: string;
  key: string;
  title: string;
  createdAt: string;
}
interface TaskCreatedEvent {
  event: "task.created";
  key: string;
  project: string;
  title: string;
  createdAt: string;
  test?: true;
}
export interface Webhooks {
  create: (scope: WebhookScope, json: string) => Promise<EndpointSummary>;
  list: () => Promise<EndpointSummary[]>;
  rename: (id: string, name: unknown) => Promise<EndpointSummary>;
  delete: (id: string) => Promise<EndpointSummary>;
  test: (id: string) => Promise<{ endpoint: EndpointSummary; outcome: DeliveryOutcome }>;
  taskCreated: (task: CreatedTask, project: string) => void;
  dispose: () => void;
}
interface DeliveryJob {
  endpoint: Endpoint;
  body: string;
  bytes: number;
  attempts: number;
  deadline: ReturnType<typeof setTimeout>;
  retry?: ReturnType<typeof setTimeout>;
  requestTimer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  resolve: (outcome: DeliveryOutcome) => void;
}

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_JOBS = 128;
const MAX_JOB_BYTES = 512 * 1024;
const CONCURRENCY = 4;
const REQUEST_MS = 2000;
const RESIDENCE_MS = 8000;
const BACKOFF_MS = [100, 300];
const messages = {
  disposed: "Webhook service disposed",
  invalid_input: "Invalid webhook configuration",
  invalid_name: `Webhook name must be text with at most ${WEBHOOK_NAME_MAX_LENGTH} characters`,
  invalid_stored: "Invalid stored webhook configuration",
  limit: "Webhook configuration limit exceeded",
  not_found: "Webhook endpoint not found",
  storage_error: "Webhook configuration unavailable",
} as const;

export class WebhookError extends Error {
  override name = "WebhookError";
  readonly code: keyof typeof messages;
  constructor(code: keyof typeof messages) {
    super(messages[code]);
    this.code = code;
  }
}

const validUrl = function validUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      Buffer.byteLength(value) <= 2048 &&
      !/\s/u.test(value) &&
      ![...value].some((character) => {
        const codePoint = character.codePointAt(0) ?? Infinity;
        return codePoint < 32 || codePoint === 127;
      }) &&
      /^[Hh][Tt][Tt][Pp][Ss]?:\/\//u.test(value) &&
      !/^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^/?#]*@/u.test(value) &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !value.includes("#")
    );
  } catch {
    return false;
  }
};
const inputSchema = z
  .object({
    authorization: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^[\u0020-\u007E]+$/u)
      .refine((value) => value === value.trim())
      .optional(),
    url: z.string().refine(validUrl),
  })
  .strict();
const createInput = inputSchema.extend({ name: z.unknown().optional() });
const inputName = z.string().trim().max(WEBHOOK_NAME_MAX_LENGTH);

const displayName = function displayName(value: unknown): string | undefined {
  const parsed = inputName.safeParse(value);
  if (!parsed.success) {
    throw new WebhookError("invalid_name");
  }
  return parsed.data || undefined;
};

const endpointSchema = inputSchema.extend({
  id: endpointId,
  name: z
    .string()
    .min(1)
    .max(WEBHOOK_NAME_MAX_LENGTH)
    .refine((value) => value === value.trim())
    .optional(),
  scope: scopeSchema,
});
const documentSchema = z
  .object({
    endpoints: z.array(endpointSchema).max(32),
    version: z.literal(1),
  })
  .strict()
  .refine((doc) => new Set(doc.endpoints.map((e) => e.id)).size === doc.endpoints.length);

const readDocument = function readDocument(value: string | undefined): EndpointDocument {
  try {
    if (value === undefined) {
      return { endpoints: [], version: 1 };
    }
    if (Buffer.byteLength(value) > MAX_CONFIG_BYTES) {
      throw new Error("Stored webhook configuration is too large");
    }
    return documentSchema.parse(JSON.parse(value));
  } catch {
    throw new WebhookError("invalid_stored");
  }
};
const summary = function summary(endpoint: Endpoint): EndpointSummary {
  return {
    hasAuthorization: endpoint.authorization !== undefined,
    id: endpoint.id,
    ...(endpoint.name ? { name: endpoint.name } : {}),
    scope: { ...endpoint.scope },
  };
};
const encode = function encode(event: TaskCreatedEvent): string {
  return JSON.stringify(
    Object.fromEntries([
      ["event", event.event],
      ["key", event.key],
      ["project", event.project],
      ["title", event.title],
      ["createdAt", event.createdAt],
      ["test", event.test],
    ]),
  );
};

export const createWebhooks = async function createWebhooks(bb: BbPluginApi): Promise<Webhooks> {
  const managedWrite = new AsyncLocalStorage<string>();
  const settings = bb.settings.define({
    taskWebhooks: {
      description: "This field does not accept edits. Use the Webhooks form below.",
      experimental_schema: z.custom<string>(
        (value) => typeof value === "string" && managedWrite.getStore() === value,
        "Use the Webhooks form or the Tasks webhook commands.",
      ),
      label: "Webhook configuration (managed by Tasks)",
      secret: true,
      type: "string",
    },
  });
  let snapshot: EndpointDocument | "invalid_stored" | "storage_error" = "storage_error";
  let settingsRevision = 0;
  let disposed = false;
  let settingsOperations: Promise<unknown> = Promise.resolve();
  const jobs = new Set<DeliveryJob>();
  let ready: DeliveryJob[] = [];
  let pendingBytes = 0;
  let active = 0;

  const warn = function warn(message: string): void {
    try {
      bb.log.warn(message);
    } catch {
      /* Logging must not affect task creation or shutdown. */
    }
  };
  const update = function update(value: string | undefined): void {
    if (disposed) {
      return;
    }
    try {
      snapshot = readDocument(value);
    } catch {
      if (snapshot !== "invalid_stored") {
        warn(messages.invalid_stored);
      }
      snapshot = "invalid_stored";
    }
  };
  const readSettings = async function readSettings(): Promise<void> {
    const revision = settingsRevision;
    let value: string | undefined;
    try {
      const current = await settings.get();
      value = current.taskWebhooks;
    } catch {
      throw new WebhookError("storage_error");
    }
    if (revision === settingsRevision) {
      update(value);
    }
  };
  settings.onChange((next) => {
    if (disposed) {
      return;
    }
    settingsRevision += 1;
    update(next.taskWebhooks);
    bb.realtime.publish(WEBHOOKS_CHANGED, {});
  });
  try {
    await readSettings();
  } catch {
    warn(messages.storage_error);
  }

  const configured = function configured(): EndpointDocument {
    if (typeof snapshot === "string") {
      throw new WebhookError(snapshot);
    }
    return snapshot;
  };
  const live = function live(): void {
    if (disposed) {
      throw new WebhookError("disposed");
    }
  };
  const endpointById = function endpointById(id: string): Endpoint {
    const endpoint = configured().endpoints.find((e) => e.id === id);
    if (!endpoint) {
      throw new WebhookError("not_found");
    }
    return endpoint;
  };
  const withSettings = function withSettings<T>(
    run: (document: EndpointDocument) => T | Promise<T>,
  ): Promise<T> {
    const next = settingsOperations.then(async () => {
      live();
      await readSettings();
      live();
      return run(configured());
    });
    settingsOperations = next.then(
      () => null,
      () => null,
    );
    return next;
  };
  const mutate = function mutate<T>(
    change: (document: EndpointDocument) => { document: EndpointDocument; result: T },
  ): Promise<T> {
    return withSettings(async (document) => {
      const changed = change(document);
      const json = JSON.stringify(changed.document);
      if (Buffer.byteLength(json) > MAX_CONFIG_BYTES || changed.document.endpoints.length > 32) {
        throw new WebhookError("limit");
      }
      try {
        await managedWrite.run(json, () => settings.experimental_set({ taskWebhooks: json }));
      } catch {
        throw new WebhookError("storage_error");
      }
      live();
      snapshot = changed.document;
      return changed.result;
    });
  };

  const report = function report(endpoint: Endpoint, outcome: DeliveryOutcome): void {
    if (outcome.code !== "delivered" && outcome.code !== "disposed") {
      warn(
        `Webhook ${endpoint.id} attempts=${outcome.attempts} code=${outcome.code}${"status" in outcome ? ` status=${outcome.status}` : ""}`,
      );
    }
  };
  const finish = function finish(job: DeliveryJob, outcome: DeliveryOutcome): void {
    if (!jobs.delete(job)) {
      return;
    }
    pendingBytes -= job.bytes;
    clearTimeout(job.deadline);
    clearTimeout(job.retry);
    clearTimeout(job.requestTimer);
    job.controller?.abort();
    ready = ready.filter((queued) => queued !== job);
    report(job.endpoint, outcome);
    job.resolve(outcome);
  };
  const request = async function request(job: DeliveryJob): Promise<DeliveryOutcome> {
    const controller = new AbortController();
    job.controller = controller;
    let timedOut = false;
    job.requestTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_MS);
    job.attempts += 1;
    try {
      const response = await fetch(job.endpoint.url, {
        body: job.body,
        headers: {
          "Content-Type": "application/json",
          ...(job.endpoint.authorization === undefined
            ? {}
            : { Authorization: job.endpoint.authorization }),
        },
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
      });
      void response.body?.cancel().catch(() => null);
      return {
        attempts: job.attempts,
        code: response.ok ? "delivered" : "http_error",
        status: response.status,
      };
    } catch {
      return { attempts: job.attempts, code: timedOut ? "timeout" : "network_error" };
    } finally {
      clearTimeout(job.requestTimer);
      job.controller = undefined;
    }
  };
  const scheduler = {
    async deliver(job: DeliveryJob): Promise<void> {
      try {
        const outcome = await request(job);
        if (!jobs.has(job)) {
          return;
        }
        const retryable =
          outcome.code === "network_error" ||
          outcome.code === "timeout" ||
          (outcome.code === "http_error" &&
            (outcome.status === 408 ||
              outcome.status === 429 ||
              (outcome.status >= 500 && outcome.status <= 599)));
        if (retryable && job.attempts <= BACKOFF_MS.length) {
          job.retry = setTimeout(
            () => {
              if (!jobs.has(job)) {
                return;
              }
              ready.push(job);
              scheduler.pump();
            },
            BACKOFF_MS[job.attempts - 1],
          );
        } else {
          finish(job, outcome);
        }
      } finally {
        active -= 1;
        scheduler.pump();
      }
    },
    pump(): void {
      while (active < CONCURRENCY && ready.length) {
        if (disposed) {
          break;
        }
        const job = ready.shift();
        if (!job) {
          throw new Error("Delivery queue is empty");
        }
        if (!jobs.has(job)) {
          continue;
        }
        active += 1;
        void scheduler.deliver(job);
      }
    },
  };
  const enqueue = function enqueue(endpoint: Endpoint, body: string): Promise<DeliveryOutcome> {
    const bytes =
      Buffer.byteLength(body) +
      Buffer.byteLength(endpoint.url) +
      Buffer.byteLength(endpoint.authorization ?? "");
    const code = (() => {
      if (disposed) {
        return "disposed";
      }
      if (jobs.size >= MAX_JOBS || pendingBytes + bytes > MAX_JOB_BYTES) {
        return "queue_full";
      }
      return null;
    })();
    if (code) {
      const outcome = { attempts: 0, code } as const;
      report(endpoint, outcome);
      return Promise.resolve(outcome);
    }
    {
      const { promise, resolve, reject } = Promise.withResolvers<
        | { code: "delivered" | "http_error"; attempts: number; status: number }
        | {
            code: "timeout" | "network_error" | "queue_full" | "expired" | "disposed";
            attempts: number;
          }
      >();
      try {
        const job: DeliveryJob = {
          attempts: 0,
          body,
          bytes,
          deadline: setTimeout(
            () => finish(job, { attempts: job.attempts, code: "expired" }),
            RESIDENCE_MS,
          ),
          endpoint,
          resolve,
        };
        jobs.add(job);
        pendingBytes += bytes;
        ready.push(job);
        scheduler.pump();
      } catch (setupError) {
        reject(setupError);
      }
      return promise;
    }
  };
  return {
    create(draftScope, json) {
      return mutate((document) => {
        let input: z.infer<typeof createInput>;
        let scope: Endpoint["scope"];
        try {
          if (Buffer.byteLength(json) > 8192) {
            throw new Error("Webhook input is too large");
          }
          input = createInput.parse(JSON.parse(json));
          scope = scopeSchema.parse(draftScope);
        } catch {
          throw new WebhookError("invalid_input");
        }
        const { name: draft, ...delivery } = input;
        const name = draft === undefined ? undefined : displayName(draft);
        const endpoint: Endpoint = {
          ...delivery,
          ...(name === undefined ? {} : { name }),
          id: `wh_${randomUUID().replaceAll("-", "")}`,
          scope,
        };
        return {
          document: { endpoints: [...document.endpoints, endpoint], version: 1 },
          result: summary(endpoint),
        };
      });
    },
    delete(id) {
      return mutate((document) => {
        const endpoint = document.endpoints.find((e) => e.id === id);
        if (!endpoint) {
          throw new WebhookError("not_found");
        }
        return {
          document: { endpoints: document.endpoints.filter((e) => e.id !== id), version: 1 },
          result: summary(endpoint),
        };
      });
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const job of jobs) {
        finish(job, { attempts: job.attempts, code: "disposed" });
      }
      ready = [];
    },
    list() {
      return withSettings((document) => document.endpoints.map(summary));
    },
    rename(id, draft) {
      return mutate((document) => {
        const index = document.endpoints.findIndex((endpoint) => endpoint.id === id);
        if (index === -1) {
          throw new WebhookError("not_found");
        }
        const name = displayName(draft);
        const existing = document.endpoints[index];
        if (!existing) {
          throw new WebhookError("not_found");
        }
        const endpoint = { ...existing };
        if (name === undefined) {
          delete endpoint.name;
        } else {
          endpoint.name = name;
        }
        const endpoints = [...document.endpoints];
        endpoints[index] = endpoint;
        return {
          document: { ...document, endpoints },
          result: summary(endpoint),
        };
      });
    },
    taskCreated(task, project) {
      if (disposed || typeof snapshot === "string") {
        return;
      }
      try {
        const body = encode({
          createdAt: task.createdAt,
          event: "task.created",
          key: task.key,
          project,
          title: task.title,
        });
        for (const endpoint of snapshot.endpoints) {
          if (endpoint.scope.kind === "global" || endpoint.scope.projectId === task.projectId) {
            void enqueue(endpoint, body);
          }
        }
      } catch {
        warn("Webhook notification failed");
      }
    },
    async test(id) {
      const endpoint = endpointById(id);
      const body = encode({
        createdAt: new Date().toISOString(),
        event: "task.created",
        key: "WEBHOOK-0",
        project: "WEBHOOK",
        test: true,
        title: "Webhook test sample",
      });
      return { endpoint: summary(endpoint), outcome: await enqueue(endpoint, body) };
    },
  };
};
