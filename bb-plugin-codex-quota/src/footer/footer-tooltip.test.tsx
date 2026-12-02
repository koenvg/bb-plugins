// @vitest-environment jsdom
import * as Tooltip from "@radix-ui/react-tooltip";
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { mountFooterAdapter } from "./footer-adapter.js";
import { footerFixture } from "./footer-fixture.test-support.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
// Matches BB's native SidebarMenuButton tooltip composition, not a mocked trigger.
const nativeFooter = function nativeFooter(open: boolean) {
  return (
    <Tooltip.Provider>
      <Tooltip.Root open={open}>
        <Tooltip.Trigger asChild>
          <button type="button" data-sidebar="menu-button" aria-label="Quota">
            <svg aria-hidden="true" />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content>Quota</Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
};
it("keeps quota details described through native tooltip open/close and removes only its own reference on disposal", async () => {
  const { sidebar, item } = footerFixture();
  const view = render(nativeFooter(false), { container: item });
  const button = within(item).getByRole("button", { name: "Quota" });
  const adapter = mountFooterAdapter(document, "codex-quota");
  ({ dispose } = adapter);
  const { 0: target } = adapter.getSnapshot();
  const status = "My Mac; 7 days; fresh; 72% remaining; observed 30 September 2026";
  // The portal renderer supplies this description; only its DOM contract matters here.
  target.container.append(
    Object.assign(document.createElement("span"), {
      id: target.descriptionId,
      textContent: status,
    }),
  );
  const references = () =>
    (button.getAttribute("aria-describedby") ?? "").split(/\s+/u).filter(Boolean);
  const expectQuotaDescription = () =>
    expect(
      within(item).getByRole("button", {
        description: /My Mac; 7 days; fresh; 72% remaining; observed/u,
        name: "Quota",
      }),
    ).toBe(button);
  expectQuotaDescription();
  view.rerender(nativeFooter(true));
  const byRole = await within(document.body).findByRole("tooltip");
  const tooltipId = byRole.id;
  await waitFor(() => expect(references()).toEqual([tooltipId, target.descriptionId]));
  expectQuotaDescription();
  view.rerender(nativeFooter(false));
  await waitFor(() => expect(references()).toEqual([target.descriptionId]));
  expectQuotaDescription();
  // Do not resurrect a removed tooltip ID or lose another host-owned reference.
  button.setAttribute("aria-describedby", "host-current-description");
  await waitFor(() =>
    expect(references()).toEqual(["host-current-description", target.descriptionId]),
  );
  expectQuotaDescription();
  const writes = vi.spyOn(button, "setAttribute");
  await act(
    fixtureReply(() => {
      sidebar.append(document.createElement("div"));
    }),
  );
  expect(writes.mock.calls.filter(([name]) => name === "aria-describedby")).toEqual([]);
  writes.mockRestore();
  // Dispose while the tooltip is open so cleanup must preserve its live ID.
  view.rerender(nativeFooter(true));
  await waitFor(() => expect(references()).toEqual([tooltipId, target.descriptionId]));
  adapter.dispose();
  expect(references()).toEqual([tooltipId]);
  expect(within(document.body).getByRole("tooltip").id).toBe(tooltipId);
  expect(document.querySelector(`[id="${target.descriptionId}"]`)).toBeNull();
  await act(
    fixtureReply(() => {
      view.rerender(nativeFooter(false));
    }),
  );
  expect(button.hasAttribute("aria-describedby")).toBe(false);
});
