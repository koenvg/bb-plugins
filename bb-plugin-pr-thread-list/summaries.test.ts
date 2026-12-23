import { fail as missingValue } from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { listSummaries, summariesFingerprint } from "./summaries";

type Sdk = Parameters<typeof listSummaries>[0];

const fakeSdk = function fakeSdk({
  plugins = [{ enabled: true, id: "github-insight", status: "running" }],
  listPlugins,
}: {
  plugins?: { id: string; enabled: boolean; status: string }[];
  listPlugins?: () => Promise<unknown>;
} = {}) {
  const metadata: Record<string, Record<string, unknown> | Error> = {
    broken: new Error("read failed"),
    old: { prSummary: { version: 1 } },
    withPr: { prSummary: { version: 1 } },
    withoutPr: {},
  };
  const getPluginMetadata = vi.fn((input: { threadId: string }) =>
    Promise.try(({ threadId }: { threadId: string }) => {
      const value = metadata[threadId] ?? missingValue("Expected metadata[threadId]");
      if (value instanceof Error) {
        throw value;
      }
      return value;
    }, input),
  );
  const sdk = {
    plugins: { list: listPlugins ?? (() => Promise.try(() => ({ plugins }))) },
    threads: {
      getPluginMetadata,
      list: vi.fn((args?: { limit?: number; offset?: number }) => {
        const rows = [
          { archivedAt: null, id: "withPr" },
          { archivedAt: null, id: "withoutPr" },
          { archivedAt: null, id: "broken" },
          { archivedAt: 5, id: "old" },
        ];
        const offset = args?.offset ?? 0;
        const limit = args?.limit ?? rows.length;
        return Promise.resolve(rows.slice(offset, offset + limit));
      }),
    },
  } as unknown as Sdk;
  return { getPluginMetadata, sdk };
};

describe("listSummaries", () => {
  it("returns the github-insight summary of each active thread that has one", async () => {
    const { sdk, getPluginMetadata } = fakeSdk();
    await expect(listSummaries(sdk)).resolves.toEqual({
      insightAvailable: true,
      summaries: { withPr: { version: 1 } },
    });
    expect(getPluginMetadata).toHaveBeenCalledWith({
      pluginId: "github-insight",
      threadId: "withPr",
    });
    expect(getPluginMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "old" }),
    );
  });
  it("reports github-insight as unavailable when it is missing or disabled", async () => {
    await Array.fromAsync(
      [[], [{ enabled: false, id: "github-insight", status: "disabled" }]],
      async (plugins) => {
        const { sdk, getPluginMetadata } = fakeSdk({ plugins });
        await expect(listSummaries(sdk)).resolves.toEqual({
          insightAvailable: false,
          summaries: {},
        });
        expect(getPluginMetadata).not.toHaveBeenCalled();
      },
    );
  });
  it("still reads summaries when the plugin list cannot be read", async () => {
    const { sdk } = fakeSdk({ listPlugins: () => Promise.reject(new Error("forbidden")) });
    await expect(listSummaries(sdk)).resolves.toMatchObject({
      insightAvailable: true,
      summaries: { withPr: {} },
    });
  });
  it("paginates active threads across multiple pages and deduplicates by id", async () => {
    const rows = Array.from({ length: 105 }, (_, index) => ({
      archivedAt: null,
      id: `thr_${index}`,
    }));
    const list = vi.fn(({ limit, offset = 0 }: { limit: number; offset?: number }) =>
      Promise.resolve(
        offset === 0 ? rows.slice(0, limit) : [rows[99], ...rows.slice(offset, offset + limit)],
      ),
    );
    const getPluginMetadata = vi.fn(({ threadId }: { threadId: string }) =>
      Promise.resolve(threadId === "thr_104" ? { prSummary: { version: 1 } } : {}),
    );
    const sdk = {
      plugins: {
        list: () =>
          Promise.resolve({
            plugins: [{ enabled: true, id: "github-insight", status: "running" }],
          }),
      },
      threads: { getPluginMetadata, list },
    } as unknown as Sdk;
    await expect(listSummaries(sdk)).resolves.toEqual({
      insightAvailable: true,
      summaries: { thr_104: { version: 1 } },
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, { archived: false, limit: 100, offset: 0 });
    expect(list).toHaveBeenNthCalledWith(2, { archived: false, limit: 100, offset: 100 });
    expect(getPluginMetadata).toHaveBeenCalledTimes(105);
  });
});

describe("summariesFingerprint", () => {
  it("is the same for the same summaries in a different key order", () => {
    const one = {
      insightAvailable: true,
      summaries: Object.fromEntries([
        [
          "a",
          Object.fromEntries([
            ["version", 1],
            ["pr", { number: 1, url: "u" }],
          ]),
        ],
        ["b", { version: 1 }],
      ]),
    };
    const two = {
      insightAvailable: true,
      summaries: Object.fromEntries([
        ["b", { version: 1 }],
        [
          "a",
          {
            pr: Object.fromEntries([
              ["url", "u"],
              ["number", 1],
            ]),
            version: 1,
          },
        ],
      ]),
    };
    expect(summariesFingerprint(one)).toBe(summariesFingerprint(two));
  });
  it("differs when a summary or the insight availability changes", () => {
    const base = { insightAvailable: true, summaries: { a: { version: 1 } } };
    expect(summariesFingerprint({ ...base, summaries: { a: { version: 2 } } })).not.toBe(
      summariesFingerprint(base),
    );
    expect(summariesFingerprint({ ...base, insightAvailable: false })).not.toBe(
      summariesFingerprint(base),
    );
  });
});
