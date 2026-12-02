// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImportPanel } from "./import-view.js";
import { importUnavailable } from "./import-contract.js";
import type { ImportCommand, ImportView } from "./import-contract.js";
import type { HistoryRequest } from "../history-contract.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

afterEach(cleanup);
type Input = HistoryRequest & {
  command: ImportCommand;
};
const show = function show(element: Parameters<typeof render>[0]) {
  const result = render(element);
  (result.container.querySelector("details") as HTMLDetailsElement).open = true;
  return result;
};
const configured: ImportView = {
  configuration: {
    bbRoot: "/source",
    ordinaryRoots: [],
    workspaces: ["/work"],
  },
  generation: null,
  reason: "ok",
};
const stopped: ImportView = {
  ...configured,
  generation: {
    bytes: 0,
    candidates: 1,
    coverage: "partial",
    diagnostics: ["workspace-unverified"],
    endAt: "2026-10-01T00:00:00.000Z",
    finished: 0,
    id: "00000000-0000-4000-8000-000000000022",
    omissions: 1,
    records: 0,
    replayed: 0,
    startAt: "2026-07-01T00:00:00.000Z",
    state: "stopped",
    workspaces: ["/work"],
  },
};
it("mount and disclosure read status only; resume/start/cancel require activation", async () => {
  const call = vi.fn((_input: Input) => Promise.resolve(stopped));
  render(<ImportPanel selection={{ generation: 1, hostId: "host-a" }} call={call} />);
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  expect(call.mock.calls[0][0].command).toEqual({ action: "status" });
  fireEvent.click(screen.getByText(`Historical import`, { selector: "summary" }));
  expect(call).toHaveBeenCalledTimes(1);
  expect((screen.getByRole("button", { name: `Start import` }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: `Resume import` }));
  await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  expect(call.mock.calls[1][0].command).toEqual({ action: "resume" });
  expect(screen.getByText(/Already committed host records remain/u)).toBeTruthy();
});
it("host selection immediately hides old roots/progress and cancels queued dispatch", async () => {
  const call = vi.fn((_input: Input) => Promise.resolve(configured));
  const f = show(<ImportPanel selection={{ generation: 1, hostId: "host-a" }} call={call} />);
  await waitFor(() =>
    expect(
      (
        screen.getByRole("button", {
          name: `Start import`,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false),
  );
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: `Start import` }));
    f.rerender(
      <ImportPanel
        selection={{ generation: 2, hostId: "host-b" }}
        selectionPending
        selectionRevision={1}
        call={call}
      />,
    );
  });
  await act(async () => {});
  expect(call).toHaveBeenCalledTimes(1);
  expect(
    (
      screen.getByRole("textbox", {
        name: "BB Pi source root",
      }) as HTMLInputElement
    ).value,
  ).toBe("");
  expect(
    (screen.getByRole("button", { name: `Cancel import` }) as HTMLButtonElement).disabled,
  ).toBe(true);
});
it("drops old in-flight results and requires explicit resume after remount", async () => {
  let release!: (v: ImportView) => void;
  const call = vi.fn((_input: Input) => {
    const gate = Promise.withResolvers<ImportView>();
    release = gate.resolve;
    return gate.promise;
  });
  const f = render(<ImportPanel selection={{ generation: 1, hostId: "host-a" }} call={call} />);
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  f.rerender(
    <ImportPanel selection={{ generation: 2, hostId: "host-b" }} selectionPending call={call} />,
  );
  await act(fixtureReply(() => release(stopped)));
  expect(screen.queryByText(/Frozen UTC range/u)).toBeNull();
  f.unmount();
  const fresh = vi.fn((_input: Input) => Promise.resolve(stopped));
  render(<ImportPanel selection={{ generation: 1, hostId: "host-a" }} call={fresh} />);
  await waitFor(() => expect(fresh).toHaveBeenCalledTimes(1));
  expect(fresh.mock.calls[0][0].command.action).toBe("status");
});
it(`saves bounded explicit configuration without starting import`, async () => {
  const call = vi.fn(
    fixtureReply((input: Input) =>
      input.command.action === "status" ? importUnavailable("not-configured") : configured,
    ),
  );
  show(<ImportPanel selection={{ generation: 1, hostId: "host-a" }} call={call} />);
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByRole("textbox", { name: "BB Pi source root" }), {
    target: { value: "/custom" },
  });
  fireEvent.change(
    screen.getByRole("textbox", {
      name: "Known workspace paths, one per line",
    }),
    { target: { value: "/work" } },
  );
  fireEvent.click(screen.getByRole("button", { name: "Save import sources" }));
  await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  expect(call.mock.calls[1][0].command).toEqual({
    action: "configure",
    configuration: {
      bbRoot: "/custom",
      ordinaryRoots: [],
      workspaces: ["/work"],
    },
  });
});
