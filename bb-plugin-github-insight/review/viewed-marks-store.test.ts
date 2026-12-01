import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { createViewedMarksStore } from "./viewed-marks-store";

const PR = { number: 42, owner: "collibra", repo: "frontend" };
const KEY = "viewed:v1:collibra/frontend#42";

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

describe("createViewedMarksStore", () => {
  it("reads no marks for a PR without an entry", async () => {
    const store = createViewedMarksStore(fakeKv().kv);

    expect(await store.get(PR)).toEqual({});
  });

  it("reads no marks from invalid stored data", async () => {
    const store = createViewedMarksStore(fakeKv({ [KEY]: { marks: "x", v: 2 } }).kv);

    expect(await store.get(PR)).toEqual({});
  });

  it("reads the marks of the PR only", async () => {
    const { kv } = fakeKv({
      [KEY]: { marks: { "a.ts": "1:aa" }, v: 1 },
      "viewed:v1:collibra/frontend#43": { marks: { "b.ts": "1:bb" }, v: 1 },
    });

    expect(await createViewedMarksStore(kv).get(PR)).toEqual({ "a.ts": "1:aa" });
  });

  it("lands two updates in a row", async () => {
    const { kv, data } = fakeKv();
    const store = createViewedMarksStore(kv);

    const results = await Promise.all([
      store.update(PR, { "a.ts": "1:aa" }, []),
      store.update(PR, { "b.ts": "1:bb" }, []),
    ]);

    expect(results).toEqual([{ kind: "ok" }, { kind: "ok" }]);
    expect(data.get(KEY)).toEqual({ marks: { "a.ts": "1:aa", "b.ts": "1:bb" }, v: 1 });
  });

  it("deletes the entry when the last mark is removed", async () => {
    const { kv, data } = fakeKv({ [KEY]: { marks: { "a.ts": "1:aa" }, v: 1 } });

    await createViewedMarksStore(kv).update(PR, {}, ["a.ts"]);

    expect(data.has(KEY)).toBe(false);
  });

  it("reports a storage error", async () => {
    const { kv } = fakeKv();
    kv.set = () =>
      Promise.try(() => {
        throw new Error("disk full");
      });

    const result = await createViewedMarksStore(kv).update(PR, { "a.ts": "1:aa" }, []);

    expect(result).toEqual({ kind: "error", message: "disk full" });
  });

  it("runs the next update after a failed one", async () => {
    const { kv, data } = fakeKv();
    const set = kv.set;
    let fail = true;
    kv.set = async (key, value) => {
      if (fail) {
        fail = false;
        throw new Error("disk full");
      }
      await set(key, value);
    };
    const store = createViewedMarksStore(kv);

    const results = await Promise.all([
      store.update(PR, { "a.ts": "1:aa" }, []),
      store.update(PR, { "b.ts": "1:bb" }, []),
    ]);

    expect(results[1]).toEqual({ kind: "ok" });
    expect(data.get(KEY)).toEqual({ marks: { "b.ts": "1:bb" }, v: 1 });
  });
});
