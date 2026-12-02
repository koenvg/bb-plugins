import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup } from "@testing-library/react";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PillSync } from "../app";
import { createHiddenPins } from "../lib/hidden-pins";
import type * as AppSdk from "@get-bb/plugin-sdk/app";

const host = vi.hoisted(() => ({ composers: [] as PluginComposerApi[] }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof AppSdk>()),
  useComposers: () => host.composers,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PillSync submission lifecycle", () => {
  it("retains an unsuccessful send beyond the removal delay, then permits manual removal", async () => {
    vi.useFakeTimers();
    const hiddenPins = createHiddenPins();
    const remove = vi.fn(() => Promise.resolve({ removed: [] }));
    const clearResolved = vi.fn(() => Promise.resolve({ removed: [] }));
    const draft = {
      attachments: [],
      mentions: [
        {
          from: 0,
          id: "a",
          kind: "plugin" as const,
          label: "1 · button",
          pluginId: "browser-annotate",
          provider: "annotation",
          to: 10,
        },
      ],
      text: "1 · button",
    };
    const composer = {
      draft,
      isSubmitting: false,
      key: "thread:thr",
      onSubmitted: () => () => {},
      scope: { kind: "thread", threadId: "thr" },
    } as unknown as PluginComposerApi;
    host.composers = [composer];
    const view = renderSlot(
      { component: PillSync },
      { hiddenPins },
      {
        rpc: { clearResolved, remove },
      },
    );
    const update = (isSubmitting: boolean, present: boolean) => {
      host.composers = [
        {
          ...composer,
          draft: present ? draft : { attachments: [], mentions: [], text: "" },
          isSubmitting,
        },
      ];
      act(() => view.lifecycle.rerender(<PillSync hiddenPins={hiddenPins} />));
    };

    update(false, false);
    expect(hiddenPins.has("a")).toBe(true);
    update(true, false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(remove).not.toHaveBeenCalled();
    expect(hiddenPins.has("a")).toBe(false);

    update(true, true);
    update(false, true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(remove).not.toHaveBeenCalled();
    expect(clearResolved).not.toHaveBeenCalled();
    expect(hiddenPins.has("a")).toBe(false);

    update(false, false);
    expect(hiddenPins.has("a")).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(remove).toHaveBeenCalledExactlyOnceWith({ id: "a", threadId: "thr" });
  });

  it("keeps the next draft visible across successful submission callbacks and subsequent sends", () => {
    vi.useFakeTimers();
    const hiddenPins = createHiddenPins();
    const clearResolved = vi.fn(() => Promise.resolve({ removed: [] }));
    const remove = vi.fn(() => Promise.resolve({ removed: [] }));
    const listeners = new Set<() => void>();
    const composer = {
      key: "thread:thr",
      onSubmitted: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      scope: { kind: "thread", threadId: "thr" },
    };
    const update = (ids: string[], isSubmitting: boolean) => {
      host.composers = [
        {
          ...composer,
          draft: {
            attachments: [],
            mentions: ids.map((id) => ({
              from: 0,
              id,
              kind: "plugin",
              label: id,
              pluginId: "browser-annotate",
              provider: "annotation",
              to: 1,
            })),
            text: ids.join(" "),
          },
          isSubmitting,
        } as unknown as PluginComposerApi,
      ];
    };
    update(["a"], false);
    const view = renderSlot(
      { component: PillSync },
      { hiddenPins },
      { rpc: { clearResolved, remove } },
    );
    const observe = (ids: string[], isSubmitting: boolean) => {
      update(ids, isSubmitting);
      act(() => view.lifecycle.rerender(<PillSync hiddenPins={hiddenPins} />));
    };
    const submitted = () =>
      act(() => {
        for (const listener of listeners) {
          listener();
        }
      });

    observe([], true);
    observe(["b"], true);
    submitted();
    observe(["b"], true);
    expect(hiddenPins.has("a")).toBe(true);
    expect(hiddenPins.has("b")).toBe(false);

    observe(["b"], false);
    observe([], true);
    submitted();
    observe([], false);
    vi.advanceTimersByTime(5000);
    expect(hiddenPins.has("b")).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(clearResolved).toHaveBeenCalledTimes(2);
  });
});
