import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import nodePath from "node:path";

const { dirname, join, resolve, sep } = nodePath;

const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/u;

export const createImageStore = function createImageStore(root: string) {
  const absoluteRoot = resolve(root);

  const pathFor = function pathFor(threadId: string, id: string): string {
    if (!SEGMENT.test(threadId) || !SEGMENT.test(id)) {
      throw new Error("Invalid annotation image path.");
    }
    return join(absoluteRoot, threadId, `${id}.jpg`);
  };

  const inside = function inside(path: string): string {
    const absolute = resolve(path);
    if (!absolute.startsWith(`${absoluteRoot}${sep}`)) {
      throw new Error("Annotation image path escapes the image directory.");
    }
    return absolute;
  };

  return {
    async exists(path: string): Promise<boolean> {
      try {
        const fileInfo = await stat(inside(path));
        return fileInfo.isFile();
      } catch {
        return false;
      }
    },
    async remove(path: string): Promise<void> {
      await rm(inside(path), { force: true });
    },
    async sweep(keep: ReadonlySet<string>, olderThan: number): Promise<void> {
      const sweepFile = async (path: string): Promise<void> => {
        if (keep.has(path)) {
          return;
        }
        const info = await stat(path).catch(() => null);
        if (info?.isFile() && info.mtimeMs < olderThan) {
          await rm(path, { force: true });
        }
      };
      const sweepDirectory = async (directory: string): Promise<void> => {
        const files = await readdir(directory).catch(() => []);
        const removals = function* removals() {
          for (const file of files) {
            yield sweepFile(join(directory, file));
          }
        };
        for await (const result of removals()) {
          void result;
        }
      };
      const threads = await readdir(absoluteRoot, { withFileTypes: true }).catch(() => []);
      const directories = function* directories() {
        for (const thread of threads) {
          if (thread.isDirectory() && SEGMENT.test(thread.name)) {
            yield sweepDirectory(join(absoluteRoot, thread.name));
          }
        }
      };
      for await (const result of directories()) {
        void result;
      }
    },
    async write(threadId: string, id: string, bytes: Uint8Array): Promise<string> {
      const path = pathFor(threadId, id);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes, { mode: 0o600 });
      return path;
    },
  };
};

export type ImageStore = ReturnType<typeof createImageStore>;
