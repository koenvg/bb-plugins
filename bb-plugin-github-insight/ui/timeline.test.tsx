// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ActionResult, rpcContract, TimelineResult } from "../contract";
import { parseTimelinePage } from "../core/timeline";
import type { TimelineEvent } from "../core/timeline";
import timelines from "../test/fixtures/pr-timelines.json";
import { forgetPrViews } from "./pr-view-snapshots";
import { TimelineSections } from "./timeline";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const Unobserved = function Unobserved() {
  return { disconnect: () => undefined, observe: () => undefined };
};

beforeAll(() => vi.stubGlobal("ResizeObserver", Unobserved));

afterEach(() => {
  cleanup();
  forgetPrViews();
});

type LoadedTimeline = Extract<TimelineResult, { kind: "ok" }>;

const page = function page(
  fixture: keyof typeof timelines,
  olderCursor: string | null = null,
): LoadedTimeline {
  const { othersComments: _, ...parsed } = parseTimelinePage(
    timelines[fixture],
    (markdown) => markdown,
  );
  return { ...parsed, kind: "ok", newCommentIds: [], olderCursor };
};

const withEvents = function withEvents(
  timelineEvents: TimelineEvent[],
  olderCursor: string | null = null,
  newCommentIds: string[] = [],
): LoadedTimeline {
  return { ...page("cli-14578"), events: timelineEvents, newCommentIds, olderCursor };
};

const scrollRoot = { current: null };

const at = "2026-10-01T10:00:00Z";
const comment = (id: string, body: string): TimelineEvent => ({
  actor: "alice",
  at,
  body,
  id,
  kind: "comment",
  url: `https://github.com/o/r/pull/1#issuecomment-${id}`,
});

interface Handlers {
  getTimeline?: (input: { before: string | null }) => TimelineResult | Promise<TimelineResult>;
  addPrComment?: () => ActionResult | Promise<ActionResult>;
  markCommentsSeen?: () => ActionResult | Promise<ActionResult>;
}

const renderTimeline = function renderTimeline(
  handlers: Handlers | TimelineResult,
  refreshedAt = 1,
) {
  const { getTimeline, addPrComment, markCommentsSeen }: Handlers =
    "kind" in handlers ? { getTimeline: () => handlers } : handlers;
  return renderSlot<
    { threadId: string; refreshedAt: number; scrollRoot: typeof scrollRoot },
    typeof rpcContract
  >(
    { component: TimelineSections },
    { refreshedAt, scrollRoot, threadId: "thr_1" },
    {
      rpc: {
        addPrComment: addPrComment ?? (() => ({ kind: "ok" })),
        getTimeline: getTimeline ?? (() => page("cli-14578")),
        markCommentsSeen: markCommentsSeen ?? (() => ({ kind: "ok" })),
      } as never,
    },
  );
};

type Slot = ReturnType<typeof renderTimeline>;

const events = function events(slot: Slot) {
  const list = slot.getByRole("region", { name: "Conversation" }).querySelector("ol");
  const items: HTMLElement[] = [];
  list?.querySelectorAll<HTMLElement>(":scope > [data-rail-item=event]").forEach((item) => {
    items.push(item);
  });
  return items;
};

const loaded = async function loaded(slot: Slot) {
  await vi.waitFor(() => expect(events(slot).length).toBeGreaterThan(0));
};

const timelineCalls = function timelineCalls(slot: Slot) {
  return slot.inspection.rpcCalls
    .filter((call) => call.method === "getTimeline")
    .map((call) => call.input);
};

describe("conversation timeline", () => {
  it("reads the newest events of its thread", async () => {
    const slot = renderTimeline(page("cli-14578"));

    await loaded(slot);

    expect(timelineCalls(slot)).toEqual([{ before: null, threadId: "thr_1" }]);
  });

  it("shows the events oldest first, with commits in a row as one entry", async () => {
    const slot = renderTimeline(page("cli-14578"));
    await loaded(slot);

    const texts = events(slot).map((item) => item.textContent ?? "");

    expect(texts[0]).toMatch(/williammartin added 1 commit/u);
    expect(texts[1]).toMatch(/copilot-pull-request-reviewer\s*Commented/u);
    expect(texts[2]).toMatch(/BagToad\s*commented/u);
    expect(texts[3]).toMatch(/added 2 commits/u);
    expect(texts.at(-1)).toMatch(/williammartin merged/u);
  });

  it("shows a comment body as Markdown with a link to GitHub", async () => {
    const body = "Use this:\n\n```ts\nconst a = 1;\n```";
    const slot = renderTimeline(withEvents([comment("1", body)]));

    await loaded(slot);
    const item = events(slot)[0];

    expect(within(item).getByTestId("bb-markdown").textContent).toBe(body);
    expect(within(item).getByRole("link").getAttribute("href")).toBe(
      "https://github.com/o/r/pull/1#issuecomment-1",
    );
  });

  it("shows a review verdict, body, and the number of inline comments", async () => {
    const review: TimelineEvent = {
      actor: "bob",
      at,
      body: "Split this",
      id: "R1",
      inlineCommentIds: ["C1", "C2", "C3"],
      inlineCount: 3,
      kind: "review",
      state: "changes_requested",
      url: "https://github.com/o/r/pull/1#pullrequestreview-1",
    };
    const slot = renderTimeline(withEvents([review]));

    await loaded(slot);
    const item = events(slot)[0];

    expect(within(item).getByText("Changes requested")).toBeTruthy();
    expect(within(item).getByText("Split this")).toBeTruthy();
    expect(within(item).getByRole("button", { name: "3 inline comments" })).toBeTruthy();
  });

  it("shows an approval without a body or inline comments", async () => {
    const slot = renderTimeline(page("cli-14578"));
    await loaded(slot);

    const approval = requireFixtureValue(
      events(slot).find((item) => /Approved/u.test(item.textContent ?? "")),
    );

    expect(within(approval).queryByRole("button")).toBeNull();
  });

  it("expands a commit group to its commits", async () => {
    const slot = renderTimeline(page("cli-14507"));
    await loaded(slot);
    const group = requireFixtureValue(
      events(slot).find((item) => /added 6 commits/u.test(item.textContent ?? "")),
    );

    fireEvent.click(within(group).getByText(/added 6 commits/u));

    const commits = within(group).getAllByTestId("timeline-commit");
    expect(commits).toHaveLength(6);
    expect(commits[0].textContent).toMatch(/^[0-9a-f]{7}/u);
  });

  it("shows closed and reopened events", async () => {
    const slot = renderTimeline(page("cli-13390"));
    await loaded(slot);

    const texts = events(slot).map((item) => item.textContent ?? "");

    expect(texts).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/github-actions closed/u),
        expect.stringMatching(/babakks reopened/u),
      ]),
    );
  });

  it("shows a ready for review event", async () => {
    const slot = renderTimeline(page("cli-14578"));
    await loaded(slot);

    expect(
      events(slot).some((item) => /marked this ready for review/u.test(item.textContent ?? "")),
    ).toBe(true);
  });

  it("says when the PR has no conversation", async () => {
    const slot = renderTimeline(withEvents([]));

    expect(await slot.findByText("No conversation yet")).toBeTruthy();
  });

  it("shows a read failure with a retry that reads again", async () => {
    let result: TimelineResult = { kind: "error", message: "rate limited" };
    const slot = renderTimeline({ getTimeline: () => result });

    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toContain("rate limited");
    result = withEvents([comment("1", "Back again")]);
    await act(() =>
      Promise.try(() => fireEvent.click(within(alert).getByRole("button", { name: "Retry" }))),
    );

    expect(await slot.findByText("Back again")).toBeTruthy();
    expect(timelineCalls(slot)).toEqual([
      { before: null, threadId: "thr_1" },
      { before: null, fresh: true, threadId: "thr_1" },
    ]);
  });

  it("shows the last conversation of the thread at once when it opens again", async () => {
    const first = renderTimeline(withEvents([comment("1", "Seen before")]));
    await loaded(first);
    first.unmount();

    const again = renderTimeline({ getTimeline: () => new Promise<TimelineResult>(() => {}) });

    expect(again.getByText("Seen before")).toBeTruthy();
  });

  it("reads again when the server says the conversation changed", async () => {
    let result = withEvents([comment("1", "First")]);
    const slot = renderTimeline({ getTimeline: () => result });
    await slot.findByText("First");
    result = withEvents([comment("1", "First"), comment("2", "Second")]);

    await slot.behavior.emitRealtime("timeline.updated", { threadId: "thr_1" });

    expect(await slot.findByText("Second")).toBeTruthy();
  });

  it("ignores a conversation change of another thread", async () => {
    const slot = renderTimeline(withEvents([comment("1", "First")]));
    await slot.findByText("First");

    await slot.behavior.emitRealtime("timeline.updated", { threadId: "thr_2" });

    expect(timelineCalls(slot)).toHaveLength(1);
  });

  it("loads older events above the newest ones", async () => {
    const slot = renderTimeline({
      getTimeline: ({ before }) =>
        before === null
          ? withEvents([comment("2", "Newer")], "Y3Vy")
          : withEvents([comment("1", "Older")], null),
    });

    const button = await slot.findByRole("button", { name: "Load older events" });
    await act(() => Promise.try(() => fireEvent.click(button)));

    expect(events(slot).map((item) => item.textContent)).toEqual([
      expect.stringContaining("Older"),
      expect.stringContaining("Newer"),
    ]);
    expect(timelineCalls(slot).at(-1)).toEqual({ before: "Y3Vy", threadId: "thr_1" });
    expect(slot.queryByRole("button", { name: "Load older events" })).toBeNull();
  });

  it("shows the new comment as the last event after a post", async () => {
    let result = withEvents([comment("1", "First")]);
    const slot = renderTimeline({
      addPrComment: () => {
        result = withEvents([comment("1", "First"), comment("2", "Thanks, fixed")]);
        return { kind: "ok" };
      },
      getTimeline: () => result,
    });
    fireEvent.change(await slot.findByRole("textbox", { name: "Comment" }), {
      target: { value: "Thanks, fixed" },
    });

    await act(() =>
      Promise.try(() => fireEvent.click(slot.getByRole("button", { name: "Comment" }))),
    );

    expect(events(slot).at(-1)?.textContent).toContain("Thanks, fixed");
    expect(timelineCalls(slot).at(-1)).toEqual({ before: null, fresh: true, threadId: "thr_1" });
  });

  it("shows a locked note instead of the comment box when the viewer cannot comment", async () => {
    const slot = renderTimeline({ ...withEvents([]), locked: true, viewerCanUpdate: false });

    expect(await slot.findByText("This conversation is locked")).toBeTruthy();
    expect(slot.queryByRole("textbox", { name: "Comment" })).toBeNull();
  });

  it("keeps the comment box on a locked PR for a viewer with write access", async () => {
    const slot = renderTimeline({ ...withEvents([]), locked: true, viewerCanUpdate: true });

    expect(await slot.findByRole("textbox", { name: "Comment" })).toBeTruthy();
  });

  it("keeps the events and the typed comment when a later read fails", async () => {
    let result: TimelineResult = withEvents([comment("1", "First")]);
    const slot = renderTimeline({ getTimeline: () => result });
    const box = (await slot.findByRole("textbox", { name: "Comment" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Half written" } });

    result = { kind: "error", message: "rate limited" };
    slot.lifecycle.rerender(
      <TimelineSections threadId="thr_1" refreshedAt={2} scrollRoot={scrollRoot} />,
    );

    const byRole = await slot.findByRole("alert");
    expect(byRole.textContent).toContain("rate limited");
    expect(slot.getByText("First")).toBeTruthy();
    expect((slot.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe(
      "Half written",
    );
  });

  it("keeps the older events when the newest page reads again", async () => {
    let newest = withEvents([comment("2", "Newer")], "Y3Vy");
    const slot = renderTimeline({
      getTimeline: ({ before }) =>
        before === null ? newest : withEvents([comment("1", "Older")], null),
    });
    const loadOlder = await slot.findByRole("button", { name: "Load older events" });
    await act(() => Promise.try(() => fireEvent.click(loadOlder)));

    newest = withEvents([comment("3", "Newest")], "Y3Vz");
    slot.lifecycle.rerender(
      <TimelineSections threadId="thr_1" refreshedAt={2} scrollRoot={scrollRoot} />,
    );

    await slot.findByText("Newest");
    expect(events(slot).map((item) => item.textContent)).toEqual([
      expect.stringContaining("Older"),
      expect.stringContaining("Newer"),
      expect.stringContaining("Newest"),
    ]);
    expect(slot.queryByRole("button", { name: "Load older events" })).toBeNull();
  });

  it("shows the PR description in its own section, outside the conversation", async () => {
    const slot = renderTimeline({
      ...withEvents([comment("1", "First comment")]),
      description: { at, author: "koenvg", body: "Fixes the total." },
    });
    await loaded(slot);

    const description = slot.getByRole("region", { name: "Description" });
    expect(description.textContent).toMatch(/koenvg\s*opened this/u);
    expect(within(description).getByTestId("bb-markdown").textContent).toBe("Fixes the total.");
    const conversation = slot.getByRole("region", { name: "Conversation" });
    expect(conversation.textContent).not.toContain("Fixes the total.");
    expect(events(slot)[0]?.textContent).toContain("First comment");
  });

  it("says when the PR has no description", async () => {
    const slot = renderTimeline({
      ...withEvents([]),
      description: { at, author: "koenvg", body: "  " },
    });

    expect(await slot.findByText("No description provided.")).toBeTruthy();
    expect(slot.getByText("No conversation yet")).toBeTruthy();
  });

  it("folds a long description until the user shows all of it", async () => {
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    try {
      const slot = renderTimeline({
        ...withEvents([]),
        description: { at, author: "koenvg", body: "A long description" },
      });

      const toggle = await slot.findByRole("button", { name: /Show full description/u });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(toggle);
      expect(slot.getByRole("button", { name: /Show less/u }).getAttribute("aria-expanded")).toBe(
        "true",
      );
    } finally {
      height.mockRestore();
    }
  });
});

const review = (id: string, body: string): TimelineEvent => ({
  actor: "bob",
  at,
  body,
  id,
  inlineCommentIds: [],
  inlineCount: 0,
  kind: "review",
  state: "commented",
  url: `https://github.com/o/r/pull/1#pullrequestreview-${id}`,
});

const cardOf = function cardOf(slot: Slot, id: string) {
  return slot.container.querySelector<HTMLElement>(`[data-timeline-comment-id="${id}"]`);
};

const seenCalls = function seenCalls(slot: Slot) {
  return slot.inspection.rpcCalls
    .filter((call) => call.method === "markCommentsSeen")
    .map((call) => call.input);
};

describe("new conversation comments", () => {
  const watched = new Map<Element, IntersectionObserverCallback>();

  const WatchCards = function WatchCards(onIntersection: IntersectionObserverCallback) {
    return {
      disconnect: () => undefined,
      observe(target: Element) {
        watched.set(target, onIntersection);
      },
    };
  };

  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", WatchCards);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  afterEach(() => {
    // Unmount before restoring observers because cleanup can flush pending effects.
    cleanup();
    vi.unstubAllGlobals();
    vi.stubGlobal("ResizeObserver", Unobserved);
    vi.restoreAllMocks();
    vi.useRealTimers();
    watched.clear();
  });

  const readFor = function readFor(ms: number, inView: boolean, element: HTMLElement) {
    vi.useFakeTimers();
    act(() => {
      watched.get(element)?.(
        [
          {
            intersectionRatio: inView ? 1 : 0,
            isIntersecting: inView,
            target: element,
          } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
      vi.advanceTimersByTime(ms);
    });
    vi.useRealTimers();
  };

  it("glows only the new comment", async () => {
    const slot = renderTimeline(
      withEvents([comment("1", "Old"), comment("2", "Old too"), comment("3", "New")], null, ["3"]),
    );
    await loaded(slot);

    expect(requireFixtureValue(cardOf(slot, "3")).classList).toContain("review-comment-new");
    expect(requireFixtureValue(cardOf(slot, "1")).classList).not.toContain("review-comment-new");
    expect(requireFixtureValue(cardOf(slot, "2")).classList).not.toContain("review-comment-new");
  });

  it("glows a new review text", async () => {
    const slot = renderTimeline(
      withEvents([review("PRR_1", "Please rename this")], null, ["PRR_1"]),
    );
    await loaded(slot);

    expect(requireFixtureValue(cardOf(slot, "PRR_1")).classList).toContain("review-comment-new");
  });

  it("saves the comment as seen after the user reads it and keeps the glow", async () => {
    const slot = renderTimeline(withEvents([comment("1", "New")], null, ["1"]));
    await loaded(slot);

    readFor(1800, true, requireFixtureValue(cardOf(slot, "1")));

    expect(requireFixtureValue(cardOf(slot, "1")).classList).toContain("review-comment-new");
    await vi.waitFor(() =>
      expect(seenCalls(slot)).toEqual([{ commentIds: ["1"], threadId: "thr_1" }]),
    );
  });

  it("does not save a comment that the user scrolls past", async () => {
    const slot = renderTimeline(withEvents([comment("1", "New")], null, ["1"]));
    await loaded(slot);

    readFor(500, true, requireFixtureValue(cardOf(slot, "1")));
    readFor(1800, false, requireFixtureValue(cardOf(slot, "1")));

    expect(seenCalls(slot)).toEqual([]);
  });

  it("keeps the glow when a refresh no longer lists the comment as new", async () => {
    let result = withEvents([comment("1", "New")], null, ["1"]);
    const slot = renderTimeline({ getTimeline: () => result });
    await loaded(slot);

    result = withEvents([comment("1", "New")]);
    slot.lifecycle.rerender(
      <TimelineSections threadId="thr_1" refreshedAt={2} scrollRoot={scrollRoot} />,
    );
    await vi.waitFor(() => expect(timelineCalls(slot)).toHaveLength(2));

    expect(requireFixtureValue(cardOf(slot, "1")).classList).toContain("review-comment-new");
  });

  it("glows a new comment from an older page", async () => {
    const slot = renderTimeline({
      getTimeline: ({ before }) =>
        before === null
          ? withEvents([comment("2", "Newer")], "Y3Vy")
          : withEvents([comment("1", "Older")], null, ["1"]),
    });
    await loaded(slot);
    await act(async () =>
      fireEvent.click(await slot.findByRole("button", { name: "Load older events" })),
    );

    expect(requireFixtureValue(cardOf(slot, "1")).classList).toContain("review-comment-new");
    expect(requireFixtureValue(cardOf(slot, "2")).classList).not.toContain("review-comment-new");
  });
});
