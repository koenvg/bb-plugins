import { describe, expect, it, vi } from "vitest";
import type { ComposerDraft, ComposerMention } from "@get-bb/plugin-sdk/app";
import { annotationIdsInDraft, createTabCapturer, withoutAnnotationPill } from "../lib/sdk-adapter";

type PluginMention = Extract<ComposerMention, { kind: "plugin" }>;

function pill(id: string, from: number, label: string): PluginMention {
  return {
    from,
    id,
    kind: "plugin",
    label,
    pluginId: "browser-annotate",
    provider: "annotation",
    to: from + label.length,
  };
}

describe("withoutAnnotationPill", () => {
  it("removes the pill and its trailing space and shifts later mentions", () => {
    const draft: ComposerDraft = {
      mentions: [pill("a", 4, "1 · button"), pill("b", 15, "2 · region")],
      text: "fix 1 · button 2 · region done",
    };

    const next = withoutAnnotationPill(draft, "a");

    expect(next.text).toBe("fix 2 · region done");
    expect(next.mentions).toEqual([pill("b", 4, "2 · region")]);
    expect(annotationIdsInDraft(next)).toEqual(["b"]);
  });

  it("keeps the draft when the pill is absent", () => {
    const draft: ComposerDraft = { mentions: [], text: "hello" };

    expect(withoutAnnotationPill(draft, "a")).toBe(draft);
  });

  it("ignores pills of other plugins with the same id", () => {
    const other: ComposerMention = { ...pill("a", 0, "x"), pluginId: "other" };

    expect(annotationIdsInDraft({ mentions: [other], text: "x" })).toEqual([]);
  });
});

describe("createTabCapturer", () => {
  function fakeSdk() {
    const captureTab = vi.fn(async () => ({
      base64: "AAA",
      height: 1800,
      mimeType: "image/jpeg" as const,
      width: 2880,
    }));
    const listTabs = vi.fn(async ({ instanceId }: { instanceId: string }) => ({
      tabs: instanceId === "win-2" ? [{ tabId: "tab-1" }] : [],
    }));
    const sdk = {
      experimental_desktopBrowsers: {
        captureTab,
        listInstances: vi.fn(async () => ({
          instances: [
            { generation: "g1", hostId: "host-1", instanceId: "win-1", label: "1" },
            { generation: "g2", hostId: "host-1", instanceId: "win-2", label: "2" },
          ],
        })),
        listTabs,
      },
      hosts: { list: vi.fn(async () => [{ id: "host-1" }]) },
    };
    return { captureTab, listTabs, sdk };
  }

  it("finds the window that owns the tab and reuses it for the next capture", async () => {
    const { sdk, captureTab, listTabs } = fakeSdk();
    const capturer = createTabCapturer(sdk as never);

    await capturer.capture({ tabId: "tab-1", threadId: "thr" });
    const second = await capturer.capture({ tabId: "tab-1", threadId: "thr" });

    expect(second).toEqual({ base64: "AAA", height: 1800, width: 2880 });
    expect(listTabs).toHaveBeenCalledTimes(2);
    expect(captureTab).toHaveBeenLastCalledWith({
      generation: "g2",
      hostId: "host-1",
      instanceId: "win-2",
      tabId: "tab-1",
      threadId: "thr",
    });
  });

  it("fails clearly when no window has the tab", async () => {
    const { sdk } = fakeSdk();

    await expect(
      createTabCapturer(sdk as never).capture({ tabId: "nope", threadId: "thr" }),
    ).rejects.toThrow("could not be found");
  });
});
