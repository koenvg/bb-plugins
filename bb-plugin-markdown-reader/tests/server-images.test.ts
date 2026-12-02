// @vitest-environment node
import { fail as missingValue } from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { destinationsResultSchema } from "../source";
import type { ReaderTarget } from "../source";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Array.fromAsync(disposers.splice(0), async (dispose) => {
    await dispose();
  });
});
const png = Buffer.from("89504e470d0a1a0a", "hex");

const setup = function setup() {
  let failure = false;
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: ({ input }) => Promise.try(() => input),
    pluginId: "markdown-reader",
    sdk: {
      environments: {
        get: () =>
          Promise.try(() => ({
            hostId: "remote",
            id: "env",
            path: "/work",
            projectId: "project",
            status: "ready",
          })),
      },
      files: {
        read: () =>
          Promise.try(() => {
            if (failure) {
              throw new Error("Confined SDK read denied: /private/outside.png");
            }
            return {
              content: png.toString("base64"),
              contentEncoding: "base64",
              sha256: "hash",
              sizeBytes: png.length,
            };
          }),
      },
      threads: {
        get: () =>
          Promise.try(() => ({ environmentId: "env", id: "thread", projectId: "project" })),
        storageLocation: () =>
          Promise.try(() => ({ hostId: "remote", storageRootPath: "/actual/storage" })),
      },
    },
  });
  disposers.push(() => harness.lifecycle.dispose());
  plugin(bb);
  const resolve = async (target: ReaderTarget, url = "picture.png") =>
    destinationsResultSchema.parse(
      await harness.behavior.callRpc("resolve_destinations", {
        requests: [{ image: true, url }],
        target,
      }),
    );
  const get = (url: string) => {
    const parsed = new URL(url, "http://plugin.test");
    return harness.behavior.fetchHttp("GET", `/image${parsed.search}`);
  };
  return {
    fail: () => {
      failure = true;
    },
    get,
    harness,
    resolve,
  };
};

const sources: { target: ReaderTarget; root: string; path: string }[] = [
  {
    path: "/work/reports/picture.png",
    root: "/work",
    target: {
      path: "reports/note.md",
      source: { environmentId: "env", kind: "workspace", projectId: null, threadId: null },
    },
  },
  {
    path: "/notes/picture.png",
    root: "/notes",
    target: {
      path: "/notes/note.md",
      source: {
        environmentId: null,
        experimental_hostId: "remote",
        kind: "host",
        projectId: null,
        threadId: null,
      },
    },
  },
  {
    path: "/actual/storage/reports/picture.png",
    root: "/actual/storage",
    target: {
      path: "reports/note.md",
      source: { environmentId: null, kind: "thread-storage", projectId: null, threadId: "thread" },
    },
  },
];

describe("single-image HTTP transport", () => {
  it.each(sources)(
    "serves only the selected $target.source.kind image without expiry or a folder lease",
    async ({ target, root, path }) => {
      const { harness, resolve, get } = setup();
      const result = await resolve(target);
      const image = result.destinations[0] ?? missingValue("Expected result.destinations[0]");
      expect(image.kind).toBe("image");
      if (image.kind !== "image") {
        throw new Error("Image missing");
      }
      expect(image).not.toHaveProperty("expiresAtMs");
      expect(image.url).not.toMatch(/remote|\/work|\/notes|\/actual|picture\.png/u);
      expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(0);
      const first = await get(image.url);
      expect(first.status).toBe(200);
      expect(Buffer.from(await first.arrayBuffer())).toEqual(png);
      expect(first.headers.get("content-type")).toBe("image/png");
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(first.headers.get("x-content-type-options")).toBe("nosniff");
      expect(first.headers.get("content-security-policy")).toContain("sandbox");
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 86_400_000);
      const later = await get(`${image.url}&path=../secret.md&rootPath=/`);
      expect(later.status).toBe(200);
      expect(Buffer.from(await later.arrayBuffer())).toEqual(png);
      expect(harness.inspection.sdk.callsTo("files.read")).toEqual([
        [{ hostId: "remote", path, rootPath: root }],
        [{ hostId: "remote", path, rootPath: root }],
      ]);
      expect(harness.inspection.sdk.callsTo("files.createPreview")).toHaveLength(0);
      expect(harness.inspection.registrations.httpRoutes).toMatchObject([
        { auth: "local", method: "GET", path: "/image" },
      ]);
    },
  );

  it("rejects modified, missing and plain-file tokens without any file read", async () => {
    const { harness, resolve, get } = setup();
    const result2 = await resolve((sources[0] ?? missingValue("Expected sources[0]")).target);
    const image = result2.destinations[0] ?? missingValue("Expected a non-null value");
    if (image.kind !== "image") {
      throw new Error("Image missing");
    }
    const asset =
      new URL(image.url, "http://plugin.test").searchParams.get("asset") ??
      missingValue("Expected a non-null value");
    const modified = Buffer.from(asset, "base64url");
    const lastByte = modified.at(-1) ?? missingValue("Expected modified[modified.length - 1]");
    modified[modified.length - 1] = lastByte % 2 === 0 ? lastByte + 1 : lastByte - 1;
    await Array.fromAsync(
      ["", "?asset=picture.png", "?asset=", `?asset=${modified.toString("base64url")}`],
      async (query) => {
        const http = await harness.behavior.fetchHttp("GET", `/image${query}`);
        expect(http.status).toBe(404);
      },
    );
    expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(0);
    await expect(get(`${image.url}/other.png`)).resolves.toMatchObject({ status: 404 });
  });

  it.each(["../outside.png", "active.svg", "file.pdf", "file.html"])(
    "does not issue access for %s",
    async (url) => {
      const { harness, resolve } = setup();
      const result3 = await resolve(
        (sources[1] ?? missingValue("Expected sources[1]")).target,
        url,
      );
      expect(result3.destinations[0]?.kind).toBe("rejected");
      expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(0);
      expect(harness.inspection.sdk.callsTo("files.createPreview")).toHaveLength(0);
    },
  );

  it("retains host-side symlink confinement and reports a readable failure without exposing paths", async () => {
    const { harness, resolve, get, fail } = setup();
    const result4 = await resolve((sources[0] ?? missingValue("Expected sources[0]")).target);
    const image = result4.destinations[0] ?? missingValue("Expected a non-null value");
    if (image.kind !== "image") {
      throw new Error("Image missing");
    }
    fail();
    const response = await get(image.url);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Image unavailable. Refresh to retry.");
    expect(harness.inspection.sdk.callsTo("files.read")).toEqual([
      [{ hostId: "remote", path: "/work/reports/picture.png", rootPath: "/work" }],
    ]);
  });

  it("invalidates old URLs on reload and gives Refresh a usable new URL", async () => {
    const { harness, resolve } = setup();
    const result5 = await resolve((sources[0] ?? missingValue("Expected sources[0]")).target);
    const old = result5.destinations[0] ?? missingValue("Expected a non-null value");
    if (old.kind !== "image") {
      throw new Error("Image missing");
    }
    const replacement = await harness.lifecycle.reload(plugin);
    disposers.push(() => replacement.harness.lifecycle.dispose());
    const oldQuery = new URL(old.url, "http://plugin.test").search;
    const http2 = await replacement.harness.behavior.fetchHttp("GET", `/image${oldQuery}`);
    expect(http2.status).toBe(404);
    const fresh =
      destinationsResultSchema.parse(
        await replacement.harness.behavior.callRpc("resolve_destinations", {
          requests: [{ image: true, url: "picture.png" }],
          target: (sources[0] ?? missingValue("Expected sources[0]")).target,
        }),
      ).destinations[0] ?? missingValue("Expected a non-null value");
    if (fresh.kind !== "image") {
      throw new Error("Image missing");
    }
    const freshQuery = new URL(fresh.url, "http://plugin.test").search;
    const http3 = await replacement.harness.behavior.fetchHttp("GET", `/image${freshQuery}`);
    expect(http3.status).toBe(200);
  });
});
