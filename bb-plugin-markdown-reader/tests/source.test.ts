import { describe, expect, it, vi } from "vitest";
import { createSourceReader, MAX_DOCUMENT_BYTES } from "../source";
import type { SourceAdapter } from "../source";

const target = {
  path: "reports/note.md",
  source: {
    environmentId: "env",
    experimental_hostId: "remote",
    kind: "workspace" as const,
    projectId: "project",
    threadId: null,
  },
};
const setup = function setup() {
  const adapter: SourceAdapter = {
    environment: vi.fn(() =>
      Promise.try(() => ({
        hostId: "remote",
        id: "env",
        path: "/work/tree",
        projectId: "project",
        status: "ready",
      })),
    ),
    findByName: vi.fn(() => Promise.try(() => [])),
    project: vi.fn(() =>
      Promise.try(() => ({
        id: "project",
        sources: [{ hostId: "remote", isDefault: true, path: "/project" }],
      })),
    ),
    read: vi.fn(() =>
      Promise.try(() => ({
        content: "# Exact\r\n",
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
        contentEncoding: "utf8" as const,
        sha256: "hash",
        sizeBytes: 9,
      })),
    ),
    resolveHostRoot: vi.fn(({ rootPath }) => Promise.try(() => rootPath)),
    storageLocation: vi.fn(() =>
      Promise.try(() => ({
        hostId: "remote",
        storageRootPath: "/data/thread-storage/thread",
      })),
    ),
    thread: vi.fn(() =>
      Promise.try(() => ({ environmentId: "env", id: "thread", projectId: "project" })),
    ),
  };
  return { adapter, reader: createSourceReader(adapter) };
};

describe("workspace source interface", () => {
  it("reads the exact remote worktree with confinement and retains source identity", async () => {
    const { reader, adapter } = setup();
    const result = await reader.read(target);
    expect(result).toEqual({
      kind: "ready",
      snapshot: {
        documentDirectory: "/work/tree/reports",
        documentPath: "/work/tree/reports/note.md",
        hostId: "remote",
        rootPath: "/work/tree",
        sha256: "hash",
        sizeBytes: 9,
        target,
        text: "# Exact\r\n",
      },
    });
    expect(adapter.read).toHaveBeenCalledWith({
      hostId: "remote",
      path: "/work/tree/reports/note.md",
      rootPath: "/work/tree",
    });
    if (result.kind === "ready") {
      expect(Object.isFrozen(result.snapshot)).toBe(true);
    }
  });
  it("uses an explicit project host rather than the default on another host", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.project).mockResolvedValue({
      id: "project",
      sources: [
        { hostId: "server", isDefault: true, path: "/wrong" },
        { hostId: "remote", isDefault: false, path: "/right" },
      ],
    });
    await reader.read({ ...target, source: { ...target.source, environmentId: null } });
    expect(adapter.read).toHaveBeenCalledWith({
      hostId: "remote",
      path: "/right/reports/note.md",
      rootPath: "/right",
    });
  });
  it("resolves thread-only workspace identity from the thread's environment", async () => {
    const { reader, adapter } = setup();
    const result = await reader.read({
      ...target,
      source: { environmentId: null, kind: "workspace", projectId: null, threadId: "thread" },
    });
    expect(result.kind).toBe("ready");
    expect(adapter.environment).toHaveBeenCalledWith("env");
  });
  it.each(["../escape.md", "/absolute.md", "a\\b.md", "%2e%2e/escape.md", "note.txt", "note.mdx"])(
    "rejects invalid target %s before a file read",
    async (path) => {
      const { reader, adapter } = setup();
      const result2 = await reader.read({ ...target, path });
      expect(result2.kind).toBe("unsupported");
      expect(adapter.read).not.toHaveBeenCalled();
    },
  );
  it("rejects inconsistent host or project identity", async () => {
    const { reader, adapter } = setup();
    const result3 = await reader.read({
      ...target,
      source: { ...target.source, experimental_hostId: "server" },
    });
    expect(result3.kind).toBe("error");
    const result4 = await reader.read({
      ...target,
      source: { ...target.source, projectId: "other" },
    });
    expect(result4.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it("does not guess a root for missing, unready, or ambiguous workspace identity", async () => {
    const { reader, adapter } = setup();
    const result5 = await reader.read({
      ...target,
      source: { environmentId: null, kind: "workspace", projectId: null, threadId: null },
    });
    expect(result5.kind).toBe("error");
    vi.mocked(adapter.environment).mockResolvedValue({
      hostId: "remote",
      id: "env",
      path: null,
      projectId: "project",
      status: "creating",
    });
    const result6 = await reader.read(target);
    expect(result6.kind).toBe("error");
    vi.mocked(adapter.project).mockResolvedValue({
      id: "project",
      sources: [
        { hostId: "remote", isDefault: false, path: "/one" },
        { hostId: "remote", isDefault: false, path: "/two" },
      ],
    });
    const result7 = await reader.read({
      ...target,
      source: { ...target.source, environmentId: null },
    });
    expect(result7.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it("reports a disconnected or missing file without substituting a local read", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.read).mockRejectedValue(new Error("Host disconnected"));
    expect(await reader.read(target)).toEqual({ kind: "error", message: "Host disconnected" });
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });
  it("accepts empty and exactly 1 MiB UTF-8 text, rejects larger or non-text data", async () => {
    const { reader, adapter } = setup();
    await Array.fromAsync(["", "x".repeat(MAX_DOCUMENT_BYTES)], async (text) => {
      vi.mocked(adapter.read).mockResolvedValue({
        content: text,
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
        contentEncoding: "utf8",
        sha256: "hash",
        sizeBytes: text.length,
      });
      const result8 = await reader.read(target);
      expect(result8.kind).toBe("ready");
    });
    await Array.fromAsync(
      [
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
        { content: "ignored", contentEncoding: "utf8" as const, sizeBytes: MAX_DOCUMENT_BYTES + 1 },
        {
          content: "x".repeat(MAX_DOCUMENT_BYTES + 1),
          // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
          contentEncoding: "utf8" as const,
          sizeBytes: 1,
        },
        { content: "AA==", contentEncoding: "base64" as const, sizeBytes: 1 },
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
        { content: "a\0b", contentEncoding: "utf8" as const, sizeBytes: 3 },
      ],
      async (file) => {
        vi.mocked(adapter.read).mockResolvedValue({ ...file, sha256: "hash" });
        const result9 = await reader.read(target);
        expect(result9.kind).toBe("unsupported");
      },
    );
  });
  it("rejects malformed RPC input at the public read boundary", async () => {
    const { reader, adapter } = setup();
    const result10 = await reader.read({ path: target.path, source: { kind: "workspace" } });
    expect(result10.kind).toBe("unsupported");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it("retains host confinement when the SDK rejects a symlink escape", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.read).mockRejectedValue(new Error("Resolved path is outside rootPath"));
    expect(await reader.read(target)).toEqual({
      kind: "error",
      message: "Resolved path is outside rootPath",
    });
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });
  it("uses host path semantics for a Windows workspace, not the server OS", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.environment).mockResolvedValue({
      hostId: "remote",
      id: "env",
      path: "C:\\work\\tree",
      projectId: "project",
      status: "ready",
    });
    const result11 = await reader.read(target);
    expect(result11.kind).toBe("ready");
    expect(adapter.read).toHaveBeenCalledWith({
      hostId: "remote",
      path: "C:\\work\\tree\\reports\\note.md",
      rootPath: "C:\\work\\tree",
    });
  });
  it("counts multibyte UTF-8 content rather than source characters", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.read).mockResolvedValue({
      content: "é".repeat(MAX_DOCUMENT_BYTES / 2 + 1),
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
      contentEncoding: "utf8",
      sha256: "hash",
      sizeBytes: 1,
    });
    const result12 = await reader.read(target);
    expect(result12.kind).toBe("unsupported");
  });
});
