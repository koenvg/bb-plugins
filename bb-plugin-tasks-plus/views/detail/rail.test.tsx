// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: false,
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  });
}

installTestPluginRuntime();
const { PropertiesRail, InlineProperties } = await import("./rail");
const { TasksRefreshProvider } = await import("../../shell/refresh");

const RailHarness = ({
  layout = "rail",
  ...props
}: ComponentProps<typeof PropertiesRail> & { layout?: "rail" | "inline" }) => {
  const [openMenu, setOpenMenu] = useState<ComponentProps<typeof PropertiesRail>["openMenu"]>(null);
  const Properties = layout === "rail" ? PropertiesRail : InlineProperties;
  return (
    <TasksRefreshProvider>
      <Properties {...props} openMenu={openMenu} onOpenMenuChange={setOpenMenu} />
    </TasksRefreshProvider>
  );
};

afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const BB_PROJECT_ID = "proj_bb0000000000000000000001";

const projectRow = function projectRow(linkedBbProjectId: string | null) {
  return {
    color: "blue",
    createdAt: "2026-07-15T00:00:00.000Z",
    folderId: null,
    id: PROJECT_ID,
    linkedBbProjectId,
    name: "Tasks Plugin",
    nextTaskNumber: 6,
    prefix: "TSK",
  };
};

const task = makeTask({
  id: "01HZZZZZZZZZZZZZZZZZZZZZT5",
  key: "TSK-5",
  number: 5,
  position: 1,
  projectId: PROJECT_ID,
  title: "Ship the rail",
});

const railProps = function railProps(linkedBbProjectId: string | null) {
  return {
    bbProjects: [{ id: BB_PROJECT_ID, name: "bb monorepo" }],
    labels: [],
    onError: () => {},
    onOpenMenuChange: () => {},
    onUpdate: () => {},
    openMenu: null,
    presets: [],
    project: projectRow(linkedBbProjectId),
    task,
    threads: [],
  };
};

describe("dispatch target rail control", () => {
  it("links a discovered bb project", async () => {
    const updateCalls: Record<string, unknown>[] = [];
    const slot = renderSlot({ component: RailHarness }, railProps(null), {
      rpc: {
        listBbProjects: () => ({
          bbProjects: [{ id: BB_PROJECT_ID, name: "bb monorepo" }],
        }),
        updateProject: (raw: unknown) => {
          const input = rpcInput(raw);
          updateCalls.push(input);
          return {
            project: {
              ...projectRow(input.linkedBbProjectId as string | null),
            },
          };
        },
      },
    });
    fireEvent.click(slot.getByRole("button", { name: "Edit dispatch target" }));
    fireEvent.click(await slot.findByLabelText("Linked bb project"));
    fireEvent.click(await slot.findByRole("option", { name: "bb monorepo" }));
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      linkedBbProjectId: BB_PROJECT_ID,
      projectId: PROJECT_ID,
    });
  });

  it("uses the updated link while open and retains an unsaved selection after a rejected save", async () => {
    const failure = Promise.withResolvers<never>();
    const updates: unknown[] = [];
    const errors: string[] = [];
    const props = { ...railProps(null), onError: (message: string) => errors.push(message) };
    const slot = renderSlot({ component: RailHarness }, props, {
      rpc: {
        listBbProjects: () => ({ bbProjects: props.bbProjects }),
        updateProject: (input: unknown) => {
          updates.push(input);
          return updates.length === 1 ? failure.promise : { project: projectRow(null) };
        },
      },
    });
    fireEvent.click(slot.getByRole("button", { name: "Edit dispatch target" }));
    const picker = await slot.findByLabelText("Linked bb project");
    expect(picker.textContent).toBe("Not linked");

    slot.lifecycle.rerender(<RailHarness {...props} project={projectRow(BB_PROJECT_ID)} />);
    expect(picker.textContent).toBe("bb monorepo");
    fireEvent.click(picker);
    fireEvent.click(await slot.findByRole("option", { name: "Unlink" }));
    const save = slot.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    expect(save.hasAttribute("disabled")).toBe(true);
    failure.reject(new Error("Fixture dispatch save failed"));
    await waitFor(() => expect(errors).toEqual(["Fixture dispatch save failed"]));
    expect(picker.textContent).toBe("Unlink");
    expect(save.hasAttribute("disabled")).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(slot.queryByLabelText("Linked bb project")).toBeNull());
    expect(updates).toEqual([
      { linkedBbProjectId: null, projectId: PROJECT_ID },
      { linkedBbProjectId: null, projectId: PROJECT_ID },
    ]);
  });
  it("shows the linked bb project's name and unlinks it", async () => {
    const updateCalls: Record<string, unknown>[] = [];
    const slot = renderSlot({ component: RailHarness }, railProps(BB_PROJECT_ID), {
      rpc: {
        listBbProjects: () => ({
          bbProjects: [{ id: BB_PROJECT_ID, name: "bb monorepo" }],
        }),
        updateProject: (raw: unknown) => {
          const input = rpcInput(raw);
          updateCalls.push(input);
          return {
            project: {
              ...projectRow(input.linkedBbProjectId as string | null),
            },
          };
        },
      },
    });
    const trigger = slot.getByRole("button", {
      name: "Edit dispatch target",
    });
    await slot.findByText("bb monorepo");

    fireEvent.click(trigger);
    fireEvent.click(await slot.findByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      linkedBbProjectId: null,
      projectId: PROJECT_ID,
    });
  });
  it.each(["rail", "inline"] as const)(
    "keeps creator attribution out of the %s properties",
    (layout) => {
      const props = railProps(null);
      const slot = renderSlot(
        { component: RailHarness },
        {
          ...props,
          layout,
          task: makeTask({ createdByThreadId: "thr_creator" }),
        },
        { rpc: { listBbProjects: () => ({ bbProjects: [] }) } },
      );
      expect(slot.getByRole("button", { name: "Todo" }).textContent).toContain("Todo");
      expect(slot.queryByRole("button", { name: "Creator thread information" })).toBeNull();
      expect(slot.queryByRole("tooltip")).toBeNull();
    },
  );
});
