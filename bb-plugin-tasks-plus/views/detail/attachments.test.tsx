// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../../shared/contract.js";
import { AttachmentsGrid } from "./attachments.js";

afterEach(() => {
  cleanup();
});

const imageAttachment = function imageAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    commentId: null,
    createdAt: "2026-07-16T00:00:00.000Z",
    fileName: "diagram.png",
    id: "01JIMAGE0000000000000000AA",
    isImage: true,
    mime: "image/png",
    sizeBytes: 1024,
    taskId: "01JTASK00000000000000000AA",
    ...overrides,
  };
};

describe("AttachmentsGrid layout", () => {
  it("groups file cards before image previews regardless of input order", () => {
    const screen = render(
      <AttachmentsGrid
        attachments={[
          imageAttachment({ id: "01JIMAGE0000000000000000A1" }),
          imageAttachment({
            fileName: "notes.md",
            id: "01JFILE00000000000000000A1",
            isImage: false,
            mime: "text/markdown",
          }),
          imageAttachment({ id: "01JIMAGE0000000000000000A2" }),
        ]}
        onRemove={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
      />,
    );
    const fileCard = screen.getByText("notes.md");
    const image =
      screen.getAllByAltText("diagram.png")[0] ?? missingValue("Expected a non-null value");
    expect(
      Math.floor(fileCard.compareDocumentPosition(image) / Node.DOCUMENT_POSITION_FOLLOWING) % 2,
    ).toBeTruthy();
  });
});

describe("AttachmentsGrid removal", () => {
  it("calls the typed removal callback after confirmation", async () => {
    const onRemove = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();
    const attachment = imageAttachment();

    const screen = render(
      <AttachmentsGrid attachments={[attachment]} onRemove={onRemove} onError={onError} />,
    );

    fireEvent.click(screen.getByLabelText("Remove diagram.png"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));

    await waitFor(() => expect(onRemove).toHaveBeenCalledWith(attachment));
    expect(onError).not.toHaveBeenCalled();
  });

  it("surfaces the server error and does not report a removal on failure", async () => {
    const onRemove = vi.fn().mockRejectedValue(new Error("blob is busy"));
    const onError = vi.fn();

    const screen = render(
      <AttachmentsGrid attachments={[imageAttachment()]} onRemove={onRemove} onError={onError} />,
    );

    fireEvent.click(screen.getByLabelText("Remove diagram.png"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));

    await waitFor(() => expect(onError).toHaveBeenCalledWith("blob is busy"));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});
