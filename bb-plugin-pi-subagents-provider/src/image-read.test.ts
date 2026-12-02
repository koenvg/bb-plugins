import { homedir } from "node:os";
import path2 from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_createDeltaAssembler as createDeltaAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { createPiDeltaTranslator } from "./delta-translation.js";

const { join, resolve } = path2;

const workspace = resolve("/workspace");

const imageBlock = {
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=",
  mimeType: "image/png",
  type: "image",
};

const createHarness = function createHarness() {
  const translator = createPiDeltaTranslator({
    resolveModelContextWindow: () => null,
  });
  const assembler = createDeltaAssembler({
    entropyPrefix: "image-read",
    providerId: "pi",
    textDeltaFlushMs: 0,
  });
  return (event: unknown, threadId = "thread-a", cwd?: string) =>
    assembler.assemble({
      deltas: translator.translate(event, {
        threadId,
        ...(cwd === undefined ? {} : { cwd }),
      }),
      threadId,
    });
};

describe("Pi native image read completion", () => {
  it.each([
    {
      args: { path: join(workspace, "asset.png") },
      imagePath: join(workspace, "asset.png"),
      name: "successful image read",
      result: { content: [imageBlock] },
    },
    {
      args: { path: join(workspace, "asset.PNG") },
      imagePath: join(workspace, "asset.PNG"),
      name: "mixed text and image",
      result: { content: [{ text: "scaled", type: "text" }, imageBlock] },
    },
    {
      args: { path: "shots/../shots/asset.jpg" },
      imagePath: join(workspace, "shots", "asset.jpg"),
      name: "cwd-relative image path",
      result: { content: [imageBlock] },
    },
    {
      args: { path: "@shots/asset.webp" },
      imagePath: join(workspace, "shots", "asset.webp"),
      name: "at-prefixed image path",
      result: { content: [imageBlock] },
    },
    {
      args: { path: "~/asset.gif" },
      imagePath: join(homedir(), "asset.gif"),
      name: "home-relative image path",
      result: { content: [imageBlock] },
    },
    ...[
      {
        name: "text at an image path",
        result: { content: [{ text: "source", type: "text" }] },
      },
      {
        isError: true,
        name: "failed image read",
        result: { content: [imageBlock] },
      },
      {
        name: "unrelated image tool",
        opensAtStart: true,
        result: { content: [imageBlock] },
        toolName: "inspect",
      },
      {
        args: { path: join(workspace, "asset") },
        name: "image content without an image extension",
        opensAtStart: true,
        result: { content: [imageBlock] },
      },
      {
        args: { path: "asset.png" },
        cwd: undefined,
        name: "relative path without a session cwd",
        opensAtStart: true,
        result: { content: [imageBlock] },
      },
      {
        args: { path: "file:///workspace/asset.png" },
        name: "URL path",
        opensAtStart: true,
        result: { content: [imageBlock] },
      },
      {
        args: {},
        name: "missing path",
        opensAtStart: true,
        result: { content: [imageBlock] },
      },
      {
        args: { path: 123 },
        name: "non-string path",
        opensAtStart: true,
        result: { content: [imageBlock] },
      },
      {
        args: { path: " " },
        name: "whitespace path",
        opensAtStart: true,
        result: { content: [imageBlock] },
      },
      {
        name: "missing image data",
        result: { content: [{ mimeType: "image/png", type: "image" }] },
      },
      {
        name: "empty image data",
        result: { content: [{ ...imageBlock, data: "" }] },
      },
      {
        name: "invalid image MIME",
        result: { content: [{ ...imageBlock, mimeType: "text/plain" }] },
      },
      { name: "malformed content", result: { content: "image" } },
      { name: "null block", result: { content: [null] } },
    ].map((control) => ({
      args: { path: join(workspace, "asset.png") },
      imagePath: null,
      ...control,
    })),
  ])("settles $name once with the correct item shape", (scenario) => {
    const toolName = "toolName" in scenario ? scenario.toolName : "read";
    const isError = "isError" in scenario ? scenario.isError : false;
    const cwd = "cwd" in scenario ? scenario.cwd : workspace;
    const translate = createHarness();
    translate({ type: "agent_start" });
    const startEvents = translate(
      {
        args: scenario.args,
        toolCallId: "read-1",
        toolName,
        type: "tool_execution_start",
      },
      "thread-a",
      cwd,
    );
    const endEvents = translate(
      {
        isError,
        result: scenario.result,
        toolCallId: "read-1",
        toolName,
        type: "tool_execution_end",
      },
      "thread-a",
      cwd,
    );
    const events = [...startEvents, ...endEvents];
    const started = events.filter((event) => event.type === "item/started");
    const completed = events.filter((event) => event.type === "item/completed");
    expect(started).toHaveLength(1);
    expect(completed).toHaveLength(1);
    expect(startEvents.some((event) => event.type === "item/started")).toBe(
      "opensAtStart" in scenario,
    );
    const id = started[0]?.item.id;
    if (scenario.imagePath === null) {
      expect(completed[0]?.item).toMatchObject({
        id,
        status: isError ? "failed" : "completed",
        tool: toolName,
        type: "toolCall",
      });
    } else {
      expect(started[0]?.item).toEqual({
        id,
        path: scenario.imagePath,
        type: "imageView",
      });
      expect(completed[0]?.item).toEqual(started[0]?.item);
    }
  });

  it("does not reuse another thread's path for overlapping tool IDs", () => {
    const translate = createHarness();
    for (const threadId of ["thread-a", "thread-b"]) {
      translate({ type: "agent_start" }, threadId);
      translate(
        {
          args: { path: "asset.png" },
          toolCallId: "shared-read",
          toolName: "read",
          type: "tool_execution_start",
        },
        threadId,
        join(workspace, threadId),
      );
    }
    for (const threadId of ["thread-b", "thread-a"]) {
      const completed = translate(
        {
          isError: false,
          result: { content: [imageBlock] },
          toolCallId: "shared-read",
          toolName: "read",
          type: "tool_execution_end",
        },
        threadId,
        join(workspace, threadId),
      ).filter((event) => event.type === "item/completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]?.item).toMatchObject({
        path: join(workspace, threadId, "asset.png"),
        type: "imageView",
      });
    }
  });

  it("keeps an image-bearing close without a start generic", () => {
    const translate = createHarness();
    translate({ type: "agent_start" });
    const completed = translate({
      isError: false,
      result: { content: [imageBlock] },
      toolCallId: "unseen-read",
      toolName: "read",
      type: "tool_execution_end",
    }).filter((event) => event.type === "item/completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]?.item).toMatchObject({
      status: "completed",
      tool: "read",
      type: "toolCall",
    });
  });
});
