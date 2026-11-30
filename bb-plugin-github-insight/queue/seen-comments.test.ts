import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { createSeenComments } from "./seen-comments";

const PR = { number: 15, owner: "Acme", repo: "API" };
const KEY = "comment-seen:v1:acme/api#15";

const fakeKv = function fakeKv(rows: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(rows));
  const kv: PluginKvStorage = {
    delete: (key) =>
      Promise.try(() => {
        data.delete(key);
      }),
    get: <T>(key: string) => Promise.try(() => data.get(key) as T | undefined),
    list: (prefix = "") =>
      Promise.try(() => [...data.keys()].filter((key) => key.startsWith(prefix))),
    set: (key, value) =>
      Promise.try(() => {
        data.set(key, value);
      }),
  };
  return { data, kv };
};

describe("seen comments", () => {
  it("reads no ids for a PR without an entry", async () => {
    expect(await createSeenComments(fakeKv().kv).get(PR)).toEqual(new Set());
  });

  it("reads no ids from invalid stored data", async () => {
    const { kv } = fakeKv({ [KEY]: { ids: "x", v: 2 } });

    expect(await createSeenComments(kv).get(PR)).toEqual(new Set());
  });

  it("adds ids to the stored ids under a lowercase key", async () => {
    const { kv, data } = fakeKv({ [KEY]: { ids: ["c1"], v: 1 } });
    const store = createSeenComments(kv);

    await store.add(PR, ["c2", "c1"]);

    expect(data.get(KEY)).toEqual({ ids: ["c1", "c2"], v: 1 });
  });

  it("lands two adds in a row", async () => {
    const { kv } = fakeKv();
    const store = createSeenComments(kv);

    await Promise.all([store.add(PR, ["c1"]), store.add(PR, ["c2"])]);

    expect(await store.get(PR)).toEqual(new Set(["c1", "c2"]));
  });

  it("deletes the ids of the PR", async () => {
    const { kv, data } = fakeKv({ [KEY]: { ids: ["c1"], v: 1 } });

    await createSeenComments(kv).delete(PR);

    expect(data.has(KEY)).toBe(false);
  });
});
