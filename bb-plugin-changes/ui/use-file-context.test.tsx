// @vitest-environment jsdom
import { startTransition, Suspense } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePatchFiles } from "@pierre/diffs";
import type { Snapshot } from "../core/text-context";
import { textRevisions } from "../core/text-context";
import { contextEligibility, prepareContextControls, useFileContext } from "./use-file-context";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const transport = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRpc: () => transport }));
const snapshot: Snapshot = {
  basis: {
    environmentId: "env",
    headSha: "a".repeat(40),
    mergeBaseRef: "b".repeat(40),
    target: { kind: "all" },
  },
  file: {
    additions: 1,
    binary: false,
    deletions: 1,
    loadMode: "auto",
    path: "a.txt",
    previousPath: null,
    status: "modified",
  },
  generation: 1,
  patch: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -2 +2 @@\n-old\n+new\n",
  threadId: "thread",
};
const response = function response(source = snapshot) {
  const revisions = textRevisions(source.basis, source.file);
  return {
    kind: "ready",
    new: {
      contents: "prefix\nnew\nsuffix\n",
      kind: "text",
      revision: revisions.new,
      sizeBytes: 18,
    },
    old: {
      contents: "prefix\nold\nsuffix\n",
      kind: "text",
      revision: revisions.old,
      sizeBytes: 18,
    },
  };
};
const deferred = function deferred() {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  return { promise, resolve };
};
const Harness = ({ source, wait }: { source: Snapshot | null; wait?: () => never }) => {
  const context = useFileContext(source);
  wait?.();
  let status: string = context.state.kind;
  if (context.state.kind === "ready") {
    status = context.state.diff.additionLines.join("");
  } else if (context.state.kind === "failed") {
    status = context.state.error.message;
  }
  return (
    <>
      <button
        type="button"
        onClick={() => {
          context.activate();
          context.activate();
        }}
      >
        Load context
      </button>
      <output>{status}</output>
    </>
  );
};
const renderSuspendedHarness = (source: Snapshot, suspend?: () => never) => (
  <Suspense fallback={<p>Loading replacement</p>}>
    <Harness source={source} wait={suspend} />
  </Suspense>
);
afterEach(cleanup);
beforeEach(() => transport.call.mockReset());

describe("per-file lazy context", () => {
  it("loads lazily once, suppresses repeated clicks and preserves full contents", async () => {
    const pending = deferred();
    transport.call.mockReturnValue(pending.promise);
    const screen = render(<Harness source={snapshot} />);
    expect(screen.getByRole("status").textContent).toBe("idle");
    expect(transport.call.mock.calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Load context" }));
    expect(screen.getByRole("status").textContent).toBe("loading");
    expect(transport.call.mock.calls).toEqual([
      [
        "getTextContext",
        {
          basis: snapshot.basis,
          file: snapshot.file,
          patch: snapshot.patch,
          threadId: "thread",
        },
      ],
    ]);
    await act(() => Promise.try(() => pending.resolve(response())));
    expect(screen.getByRole("status").textContent).toBe("prefix\nnew\nsuffix\n");
    fireEvent.click(screen.getByRole("button"));
    expect(transport.call.mock.calls).toHaveLength(1);
  });
  it("retains a retryable read failure and successfully retries", async () => {
    transport.call.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(response());
    const screen = render(<Harness source={snapshot} />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Could not load context. Retry."),
    );
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("prefix\nnew\nsuffix\n"),
    );
  });
  it("refuses drift and asks for refresh rather than retrying mismatched data", async () => {
    transport.call.mockResolvedValue({
      ...response(),
      new: { ...response().new, contents: "DRIFT!\nnew\nsuffix\n" },
    });
    const screen = render(<Harness source={snapshot} />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "Context does not match this diff. Refresh changes.",
      ),
    );
    fireEvent.click(screen.getByRole("button"));
    expect(transport.call.mock.calls).toHaveLength(1);
  });
  it.each([
    ["generation", { ...snapshot, generation: 2 }],
    ["patch", { ...snapshot, patch: snapshot.patch.replace("+new", "+NEW") }],
    ["thread", { ...snapshot, threadId: "other" }],
    ["environment", { ...snapshot, basis: { ...snapshot.basis, environmentId: "other" } }],
    [
      "target",
      { ...snapshot, basis: { ...snapshot.basis, target: { kind: "uncommitted" as const } } },
    ],
    ["revision", { ...snapshot, basis: { ...snapshot.basis, headSha: "c".repeat(40) } }],
    ["path", { ...snapshot, file: { ...snapshot.file, path: "other.txt" } }],
    ["previous path", { ...snapshot, file: { ...snapshot.file, previousPath: "previous.txt" } }],
    ["inactivity", null],
  ])("ignores late replies after %s changes and identity reuse", async (_name, changed) => {
    const pending = deferred();
    transport.call.mockReturnValueOnce(pending.promise).mockResolvedValue(response());
    const screen = render(<Harness source={snapshot} />);
    fireEvent.click(screen.getByRole("button"));
    screen.rerender(<Harness source={changed} />);
    expect(screen.getByRole("status").textContent).toBe("idle");
    screen.rerender(<Harness source={snapshot} />);
    await act(() => Promise.try(() => pending.resolve(response())));
    expect(screen.getByRole("status").textContent).toBe("idle");
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("prefix\nnew\nsuffix\n"),
    );
  });
  it("keeps the request for the visible file when a replacement render suspends", async () => {
    const pending = deferred();
    const replacement = deferred();
    const wait = vi.fn(() => {
      throw replacement.promise;
    });
    transport.call.mockReturnValue(pending.promise);
    const screen = render(renderSuspendedHarness(snapshot));
    fireEvent.click(screen.getByRole("button", { name: "Load context" }));
    await act(() =>
      Promise.try(() => {
        startTransition(() =>
          screen.rerender(renderSuspendedHarness({ ...snapshot, generation: 2 }, wait)),
        );
      }),
    );
    expect(wait).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("loading");
    await act(() => Promise.try(() => pending.resolve(response())));
    expect(screen.getByRole("status").textContent).toBe("prefix\nnew\nsuffix\n");
    expect(transport.call).toHaveBeenCalledTimes(1);
  });
  it("discards replies after unmount", async () => {
    const pending = deferred();
    transport.call.mockReturnValueOnce(pending.promise).mockResolvedValue(response());
    const first = render(<Harness source={snapshot} />);
    fireEvent.click(first.getByRole("button"));
    first.unmount();
    await act(() => Promise.try(() => pending.resolve(response())));
    const second = render(<Harness source={snapshot} />);
    expect(second.getByRole("status").textContent).toBe("idle");
    fireEvent.click(second.getByRole("button"));
    await waitFor(() =>
      expect(second.getByRole("status").textContent).toBe("prefix\nnew\nsuffix\n"),
    );
  });
  it("offers only supported partial text, with an explicit quoted-path limit", () => {
    const [parsed] = parsePatchFiles(snapshot.patch);
    const [partial] = parsed.files;
    expect(contextEligibility(snapshot, partial)).toBe(null);
    expect(
      contextEligibility({ ...snapshot, file: { ...snapshot.file, path: "my file.txt" } }, partial),
    ).toBe("Context is unavailable for quoted file paths.");
    expect(
      contextEligibility({ ...snapshot, file: { ...snapshot.file, binary: true } }, partial),
    ).toBe("Context is unavailable for this file.");
    expect(contextEligibility(null, partial)).toBe("");
    expect(contextEligibility(snapshot, { ...partial, isPartial: false })).toBe("");
  });
  it("labels native controls and activates the existing click action with Enter and Space", () => {
    const node = document.createElement("div");
    document.body.append(node);
    const root = node.attachShadow({ mode: "open" });
    root.innerHTML =
      '<div role="button" data-expand-button data-expand-down></div><div role="button" data-expand-button data-expand-up></div><output></output>';
    const above = requireFixtureValue(root.querySelector<HTMLElement>("[data-expand-down]"));
    const below = requireFixtureValue(root.querySelector<HTMLElement>("[data-expand-up]"));
    const revealed: string[] = [];
    above.addEventListener("click", () => {
      revealed.push("prefix");
      requireFixtureValue(root.querySelector("output")).textContent = "prefix revealed";
    });
    below.addEventListener("click", () => {
      revealed.push("suffix");
      requireFixtureValue(root.querySelector("output")).textContent = "suffix revealed";
    });
    prepareContextControls(node);
    prepareContextControls(node);
    expect([
      above.tabIndex,
      above.getAttribute("aria-label"),
      below.getAttribute("aria-label"),
    ]).toEqual([0, "Expand unchanged lines above", "Expand unchanged lines below"]);
    above.focus();
    fireEvent.keyDown(above, { key: "Enter" });
    expect(requireFixtureValue(root.querySelector("output")).textContent).toBe("prefix revealed");
    below.focus();
    fireEvent.keyDown(below, { key: " " });
    expect(requireFixtureValue(root.querySelector("output")).textContent).toBe("suffix revealed");
    expect(revealed).toEqual(["prefix", "suffix"]);
    node.remove();
  });
});
