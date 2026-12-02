import { fail as missingValue } from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createSourceReader } from "../source";
import type { ReaderTarget, SourceAdapter } from "../source";

const targets: ReaderTarget[] = [
  {
    path: "reports/note.md",
    source: { environmentId: null, kind: "workspace", projectId: null, threadId: "thread" },
  },
  {
    path: "/notes/note.md",
    source: { environmentId: null, kind: "host", projectId: null, threadId: "thread" },
  },
  {
    path: "reports/note.md",
    source: { environmentId: null, kind: "thread-storage", projectId: null, threadId: "thread" },
  },
];
const setup = function setup() {
  const adapter: SourceAdapter = {
    environment: vi.fn(() =>
      Promise.try(() => ({
        hostId: "remote",
        id: "env",
        path: "/work",
        projectId: "project",
        status: "ready",
      })),
    ),
    findByName: vi.fn(() => Promise.try(() => [])),
    project: vi.fn(() =>
      Promise.try(() => ({
        id: "project",
        sources: [{ hostId: "server", isDefault: true, path: "/wrong" }],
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
        storageRootPath: "/host-data/thread-storage/thread",
      })),
    ),
    thread: vi.fn(() =>
      Promise.try(() => ({ environmentId: "env", id: "thread", projectId: "project" })),
    ),
  };
  return { adapter, reader: createSourceReader(adapter) };
};

describe("all live source identities", () => {
  it.each(targets)(
    "routes $source.kind to the explicit remote host and confined root",
    async (target) => {
      const { reader, adapter } = setup();
      const result = await reader.read(target);
      let rootPath;
      if (target.source.kind === "workspace") {
        rootPath = "/work" as const;
      } else if (target.source.kind === "host") {
        rootPath = "/notes" as const;
      } else {
        rootPath = "/host-data/thread-storage/thread" as const;
      }
      const path = target.source.kind === "host" ? target.path : `${rootPath}/${target.path}`;
      expect(result).toMatchObject({
        kind: "ready",
        snapshot: { documentPath: path, hostId: "remote", rootPath, target, text: "# Exact\r\n" },
      });
      expect(adapter.read).toHaveBeenCalledExactlyOnceWith({ hostId: "remote", path, rootPath });
      expect(adapter.project).not.toHaveBeenCalled();
      if (result.kind === "ready") {
        expect(Object.isFrozen(result.snapshot)).toBe(true);
        expect(Object.isFrozen(result.snapshot.target.source)).toBe(true);
      }
    },
  );
  it("uses an explicit host-only opener without guessing a thread or environment", async () => {
    const { reader, adapter } = setup();
    const target = {
      path: "/notes/note.md",
      source: {
        environmentId: null,
        experimental_hostId: "remote",
        kind: "host",
        projectId: null,
        threadId: null,
      },
    };
    const result2 = await reader.read(target);
    expect(result2.kind).toBe("ready");
    expect(adapter.read).toHaveBeenCalledExactlyOnceWith({
      hostId: "remote",
      path: "/notes/note.md",
      rootPath: "/notes",
    });
    expect(adapter.thread).not.toHaveBeenCalled();
    expect(adapter.environment).not.toHaveBeenCalled();
  });
  it("uses host environment identity without requiring a ready workspace root", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.environment).mockResolvedValue({
      hostId: "remote",
      id: "env",
      path: null,
      projectId: "project",
      status: "archived",
    });
    const result3 = await reader.read({
      ...targets[1],
      source: { environmentId: "env", kind: "host", projectId: "project", threadId: null },
    });
    expect(result3.kind).toBe("ready");
    expect(adapter.read).toHaveBeenCalledWith({
      hostId: "remote",
      path: "/notes/note.md",
      rootPath: "/notes",
    });
  });
  it("resolves storage from the named thread, not a constructed path or workspace root", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.thread).mockResolvedValue({
      environmentId: null,
      id: "other-thread",
      projectId: "project",
    });
    vi.mocked(adapter.storageLocation).mockResolvedValue({
      hostId: "storage-remote",
      storageRootPath: "/actual/storage/root",
    });
    const result4 = await reader.read({
      ...targets[2],
      source: {
        environmentId: null,
        kind: "thread-storage",
        projectId: null,
        threadId: "other-thread",
      },
    });
    expect(result4.kind).toBe("ready");
    expect(adapter.storageLocation).toHaveBeenCalledExactlyOnceWith("other-thread");
    expect(adapter.environment).not.toHaveBeenCalled();
    expect(adapter.read).toHaveBeenCalledWith({
      hostId: "storage-remote",
      path: "/actual/storage/root/reports/note.md",
      rootPath: "/actual/storage/root",
    });
  });
  it.each(["host", "thread-storage"] as const)(
    "rejects missing %s identity with no read",
    async (kind) => {
      const { reader, adapter } = setup();
      const result5 = await reader.read({
        path: kind === "host" ? "/notes/note.md" : "note.md",
        source: { environmentId: null, kind, projectId: "project", threadId: null },
      });
      expect(result5.kind).toBe("error");
      expect(adapter.read).not.toHaveBeenCalled();
      expect(adapter.project).not.toHaveBeenCalled();
    },
  );
  it("does not use a project default when a host thread has no environment", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.thread).mockResolvedValue({
      environmentId: null,
      id: "thread",
      projectId: "project",
    });
    const result6 = await reader.read(targets[1]);
    expect(result6.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
    expect(adapter.project).not.toHaveBeenCalled();
  });
  it.each(targets)(
    "rejects mismatched $source.kind thread/project/environment/host identities",
    async (target) => {
      await Array.fromAsync(
        [{ projectId: "wrong" }, { environmentId: "wrong" }, { experimental_hostId: "wrong" }],
        async (patch) => {
          const { reader, adapter } = setup();
          const result7 = await reader.read({ ...target, source: { ...target.source, ...patch } });
          expect(result7.kind).toBe("error");
          expect(adapter.read).not.toHaveBeenCalled();
        },
      );
      const { reader, adapter } = setup();
      vi.mocked(adapter.thread).mockResolvedValue({
        environmentId: "env",
        id: "wrong",
        projectId: "project",
      });
      const result8 = await reader.read(target);
      expect(result8.kind).toBe("error");
      expect(adapter.read).not.toHaveBeenCalled();
    },
  );
  it.each(targets)(
    "propagates $source.kind missing/access/disconnection and symlink confinement errors without another read",
    async (target) => {
      await Array.fromAsync(
        ["File missing", "Access denied", "Host disconnected", "Resolved path is outside rootPath"],
        async (message) => {
          const { reader, adapter } = setup();
          vi.mocked(adapter.read).mockRejectedValue(new Error(message));
          expect(await reader.read(target)).toEqual({ kind: "error", message });
          expect(adapter.read).toHaveBeenCalledTimes(1);
          expect(
            (vi.mocked(adapter.read).mock.calls[0] ?? missingValue("Expected a non-null value"))[0]
              .hostId,
          ).toBe("remote");
          expect(
            (vi.mocked(adapter.read).mock.calls[0] ?? missingValue("Expected a non-null value"))[0]
              .rootPath,
          ).toBeTruthy();
        },
      );
    },
  );
  it.each(["", "relative/root"])(
    "rejects an invalid actual storage root '%s'",
    async (storageRootPath) => {
      const { reader, adapter } = setup();
      vi.mocked(adapter.storageLocation).mockResolvedValue({ hostId: "remote", storageRootPath });
      const result9 = await reader.read(targets[2]);
      expect(result9.kind).toBe("error");
      expect(adapter.read).not.toHaveBeenCalled();
    },
  );
  it.each(["", "relative/root"])("rejects an invalid workspace root '%s'", async (path) => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.environment).mockResolvedValue({
      hostId: "remote",
      id: "env",
      path,
      projectId: "project",
      status: "ready",
    });
    const result10 = await reader.read(targets[0]);
    expect(result10.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it.each(targets)("rejects missing resolved $source.kind host identity", async (target) => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.environment).mockResolvedValue({
      hostId: "",
      id: "env",
      path: "/work",
      projectId: "project",
      status: "ready",
    });
    vi.mocked(adapter.storageLocation).mockResolvedValue({
      hostId: "",
      storageRootPath: "/storage",
    });
    const result11 = await reader.read(target);
    expect(result11.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it.each([
    "note.md",
    "../note.md",
    "/notes/../note.md",
    "/notes/%2e%2e/note.md",
    "/notes/note.mdx",
    "/notes/note.md\0",
    "C:note.md",
    "\\\\?\\C:\\notes\\note.md",
  ])("rejects unsafe or non-absolute host path %s", async (path) => {
    const { reader, adapter } = setup();
    const result12 = await reader.read({ ...targets[1], path });
    expect(result12.kind).toBe("unsupported");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it.each(["/note.md", "../note.md", "a/../../note.md", "%2e%2e/note.md", "a\\note.md"])(
    "rejects storage traversal %s",
    async (path) => {
      const { reader, adapter } = setup();
      const result13 = await reader.read({ ...targets[2], path });
      expect(result13.kind).toBe("unsupported");
      expect(adapter.read).not.toHaveBeenCalled();
    },
  );
  it.each(["C:\\notes\\note.md", "C:/notes/note.md", "\\\\machine\\share\\notes\\note.md"])(
    "confines a Windows host path %s with host path semantics",
    async (path) => {
      const { reader, adapter } = setup();
      const result = await reader.read({ ...targets[1], path });
      expect(result.kind).toBe("ready");
      const normalized = path.replaceAll("/", "\\");
      expect(adapter.read).toHaveBeenCalledWith({
        hostId: "remote",
        path: normalized,
        rootPath: normalized.slice(0, normalized.lastIndexOf("\\")),
      });
    },
  );
  it("uses Windows storage root semantics on the remote host", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.storageLocation).mockResolvedValue({
      hostId: "remote",
      storageRootPath: "C:\\data\\thread-storage\\thread",
    });
    const result14 = await reader.read(targets[2]);
    expect(result14.kind).toBe("ready");
    expect(adapter.read).toHaveBeenCalledWith({
      hostId: "remote",
      path: "C:\\data\\thread-storage\\thread\\reports\\note.md",
      rootPath: "C:\\data\\thread-storage\\thread",
    });
  });
  it.each(targets)(
    "does not return rejected $source.kind source text for parsing",
    async (target) => {
      const { reader, adapter } = setup();
      await Array.fromAsync(
        [
          // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
          { content: "rejected", contentEncoding: "utf8" as const, sizeBytes: 1_048_577 },
          // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
          { content: "a\0b", contentEncoding: "utf8" as const, sizeBytes: 3 },
          { content: "/w==", contentEncoding: "base64" as const, sizeBytes: 1 },
          // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
          { content: "\uD800", contentEncoding: "utf8" as const, sizeBytes: 3 },
        ],
        async (file) => {
          vi.mocked(adapter.read).mockResolvedValue({ ...file, sha256: "hash" });
          const result = await reader.read(target);
          expect(result.kind).toBe("unsupported");
          expect(result).not.toHaveProperty("snapshot");
          expect(result).not.toHaveProperty("content");
          if (result.kind !== "ready") {
            expect(result.message).toMatch(/1 MiB|non-text|UTF-8/u);
          }
        },
      );
    },
  );
  it("does not override a host thread's missing environment with an asserted host", async () => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.thread).mockResolvedValue({
      environmentId: null,
      id: "thread",
      projectId: "project",
    });
    const result15 = await reader.read({
      ...targets[1],
      source: {
        ...(targets[1] ?? missingValue("Expected targets[1]")).source,
        experimental_hostId: "remote",
      },
    });
    expect(result15.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it("rejects unverified project identity on a host-only target", async () => {
    const { reader, adapter } = setup();
    const result16 = await reader.read({
      path: "/notes/note.md",
      source: {
        environmentId: null,
        experimental_hostId: "remote",
        kind: "host",
        projectId: "other-project",
        threadId: null,
      },
    });
    expect(result16.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it.each([
    targets[0] ?? missingValue("Expected targets[0]"),
    targets[1] ?? missingValue("Expected targets[1]"),
  ])("rejects a mismatched resolved environment for $source.kind", async (target) => {
    const { reader, adapter } = setup();
    vi.mocked(adapter.environment).mockResolvedValue({
      hostId: "remote",
      id: "other-env",
      path: "/work",
      projectId: "project",
      status: "ready",
    });
    const result17 = await reader.read(target);
    expect(result17.kind).toBe("error");
    expect(adapter.read).not.toHaveBeenCalled();
  });
  it("preserves valid replacement characters, BOM, Unicode, CRLF and the caller's target unchanged", async () => {
    const { reader, adapter } = setup();
    const text = "\uFEFF# 日本語\r\n\r\nActual \uFFFD and é  \r\n";
    vi.mocked(adapter.read).mockResolvedValue({
      content: text,
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
      contentEncoding: "utf8",
      sha256: "hash",
      sizeBytes: new TextEncoder().encode(text).length,
    });
    const target = structuredClone(targets[2] ?? missingValue("Expected targets[2]"));
    const result = await reader.read(target);
    expect(result).toMatchObject({ kind: "ready", snapshot: { text } });
    expect(Object.isFrozen(target)).toBe(false);
    if (result.kind === "ready") {
      target.path = "changed.md";
      expect(result.snapshot.target.path).toBe("reports/note.md");
    }
  });
});

const setupMissing = function setupMissing(matches: string[]) {
  const { adapter } = setup();
  vi.mocked(adapter.read).mockRejectedValueOnce(
    new Error("HTTP 404: Path does not exist: /work/project-instructions.md"),
  );
  const findByName = vi.fn((): Promise<string[]> => Promise.try(() => matches));
  const reader = createSourceReader({ ...adapter, findByName });
  return { adapter, findByName, reader };
};

describe("bare file names missing at the source root", () => {
  const bare: ReaderTarget = {
    path: "project-instructions.md",
    source: { environmentId: null, kind: "workspace", projectId: null, threadId: "thread" },
  };

  it("opens the only file with that name below the root", async () => {
    const { adapter, reader, findByName } = setupMissing(["knowledge/project-instructions.md"]);
    expect(await reader.read(bare)).toMatchObject({
      kind: "ready",
      snapshot: {
        documentPath: "/work/knowledge/project-instructions.md",
        rootPath: "/work",
        target: { path: "knowledge/project-instructions.md", source: bare.source },
      },
    });
    expect(findByName).toHaveBeenCalledExactlyOnceWith({
      hostId: "remote",
      name: "project-instructions.md",
      rootPath: "/work",
    });
    expect(adapter.read).toHaveBeenLastCalledWith({
      hostId: "remote",
      path: "/work/knowledge/project-instructions.md",
      rootPath: "/work",
    });
  });

  it("lists every match when the name is ambiguous", async () => {
    const { reader } = setupMissing(["a/project-instructions.md", "b/project-instructions.md"]);
    const result = await reader.read(bare);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("a/project-instructions.md");
      expect(result.message).toContain("b/project-instructions.md");
    }
  });

  it("keeps the original error when no file has that name", async () => {
    const { reader } = setupMissing([]);
    expect(await reader.read(bare)).toEqual({
      kind: "error",
      message: "HTTP 404: Path does not exist: /work/project-instructions.md",
    });
  });

  it("keeps the original error when the search fails", async () => {
    const { reader, findByName } = setupMissing([]);
    findByName.mockRejectedValueOnce(new Error("Host disconnected"));
    expect(await reader.read(bare)).toEqual({
      kind: "error",
      message: "HTTP 404: Path does not exist: /work/project-instructions.md",
    });
  });

  it("keeps the original error when the unreadable file exists at the root", async () => {
    const { reader, adapter } = setupMissing([
      "project-instructions.md",
      "knowledge/project-instructions.md",
    ]);
    expect(await reader.read(bare)).toMatchObject({ kind: "error" });
    expect(adapter.read).toHaveBeenCalledOnce();
  });

  it("does not search for a path that names a directory", async () => {
    const { reader, findByName } = setupMissing(["other/note.md"]);
    const result18 = await reader.read(targets[0] ?? missingValue("Expected targets[0]"));
    expect(result18.kind).toBe("error");
    expect(findByName).not.toHaveBeenCalled();
  });
});

describe("workspace paths missing from the workspace", () => {
  const workspace = targets[0] ?? missingValue("Expected targets[0]");
  const missing = Object.assign(new Error("HTTP 404: Path does not exist: /work/reports/note.md"), {
    status: 404,
  });
  const storageRoot = "/host-data/thread-storage/thread";

  it("opens the same path from the thread's storage", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(missing);
    expect(await reader.read(workspace)).toMatchObject({
      kind: "ready",
      snapshot: {
        documentPath: `${storageRoot}/reports/note.md`,
        rootPath: storageRoot,
        target: { path: "reports/note.md", source: { kind: "thread-storage", threadId: "thread" } },
      },
    });
    expect(adapter.read).toHaveBeenLastCalledWith({
      hostId: "remote",
      path: `${storageRoot}/reports/note.md`,
      rootPath: storageRoot,
    });
  });

  it("prefers the exact storage path over a workspace file found by name", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(missing);
    vi.mocked(adapter.findByName).mockResolvedValue(["docs/note.md"]);
    const bare = { ...workspace, path: "note.md" };
    expect(await reader.read(bare)).toMatchObject({
      kind: "ready",
      snapshot: { documentPath: `${storageRoot}/note.md` },
    });
    expect(adapter.findByName).not.toHaveBeenCalled();
  });

  it("searches the workspace by name when storage also misses", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    vi.mocked(adapter.findByName).mockResolvedValue(["docs/note.md"]);
    expect(await reader.read({ ...workspace, path: "note.md" })).toMatchObject({
      kind: "ready",
      snapshot: { documentPath: "/work/docs/note.md" },
    });
  });

  it("keeps the workspace error when thread storage also misses", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    expect(await reader.read(workspace)).toEqual({ kind: "error", message: missing.message });
  });

  it("does not look in thread storage for errors other than a missing file", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(
      Object.assign(new Error("Access denied"), { status: 403 }),
    );
    expect(await reader.read(workspace)).toEqual({ kind: "error", message: "Access denied" });
    expect(adapter.storageLocation).not.toHaveBeenCalled();
  });

  it("does not look in thread storage without a thread", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(missing);
    const target = {
      path: "reports/note.md",
      source: { environmentId: "env", kind: "workspace", projectId: null, threadId: null },
    };
    expect(await reader.read(target)).toEqual({ kind: "error", message: missing.message });
    expect(adapter.storageLocation).not.toHaveBeenCalled();
  });

  it("does not open thread storage on another host than the one requested", async () => {
    const { adapter, reader } = setup();
    vi.mocked(adapter.read).mockRejectedValueOnce(missing);
    vi.mocked(adapter.storageLocation).mockResolvedValue({
      hostId: "other",
      storageRootPath: storageRoot,
    });
    const target = {
      ...workspace,
      source: { ...workspace.source, experimental_hostId: "remote" },
    };
    expect(await reader.read(target)).toEqual({ kind: "error", message: missing.message });
    expect(adapter.read).toHaveBeenCalledOnce();
  });
});
