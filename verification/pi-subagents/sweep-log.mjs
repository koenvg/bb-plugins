import { watch as watchFile, constants } from "node:fs";
import { readdir, open, lstat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

const filename = (name) => /^host-daemon(?:\.\d+)?\.log$/u.test(name);
const ownedId = (value, prefix) => new RegExp(`^${prefix}_[a-z0-9]{1,64}$`, "u").test(value ?? "");

const validateLogFile = (source) => {
  if (!source.isFile() || source.uid !== process.getuid()) {
    throw new Error("INVALID_SWEEP_LOG_SOURCE");
  }
  if (source.size > 64 * 1024 * 1024) {
    throw new Error("SWEEP_LOG_BYTE_LIMIT");
  }
};

/** A positive log receipt, not daemon authentication or approval. Run in a
 * separate controller. Notification names are hints, never ingestion filters. */
export const openSweepLog = async function openSweepLog({
  directory,
  scope,
  afterMs,
  timeoutMs,
  watch = watchFile,
}) {
  if (
    typeof directory !== "string" ||
    !ownedId(scope?.controlThreadId, "thr") ||
    !ownedId(scope?.targetThreadId, "thr") ||
    scope.controlThreadId === scope.targetThreadId ||
    !ownedId(scope?.environmentId, "env") ||
    !Number.isSafeInteger(afterMs) ||
    afterMs < 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new Error("INVALID_SWEEP_LOG_PLAN");
  }
  const started = performance.now();
  let closed = false;
  let dirty = false;
  let readBytes = 0;
  let scanning = false;
  let directorySource;
  const checkDirectory = async () => {
    const source = await lstat(directory);
    if (
      !source.isDirectory() ||
      source.uid !== process.getuid() ||
      (directorySource &&
        (source.ino !== directorySource.ino ||
          source.dev !== directorySource.dev ||
          source.uid !== directorySource.uid))
    ) {
      throw new Error("INVALID_SWEEP_LOG_SOURCE");
    }
    return source;
  };
  const { promise: receipt, resolve, reject } = Promise.withResolvers();
  // Observe failure while the caller is still arming.
  receipt.catch(() => null);
  const handles = new Map();
  const states = new Map();
  let timer = null;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    timer = null;
    for (const h of handles.values()) {
      h.close();
    }
    handles.clear();
  };
  const fail = (code) => {
    if (!closed) {
      close();
      reject(new Error(code));
    }
  };
  const accept = (raw, frame, file, source) => {
    let log;
    try {
      log = JSON.parse(raw);
    } catch {
      throw new Error("INVALID_SWEEP_LOG_LINE");
    }
    if (
      log?.msg !== "Reaped idle provider sessions" ||
      !Number.isSafeInteger(log.time) ||
      log.time < afterMs
    ) {
      return;
    }
    if (!Array.isArray(log.sessions) || log.sessions.length > 128) {
      throw new Error("INVALID_SWEEP_LOG_LINE");
    }
    if (
      log.sessions.some(
        (s) =>
          s?.threadId === scope.targetThreadId &&
          s.environmentId === scope.environmentId &&
          s.providerId === "pi-subagents",
      )
    ) {
      throw new Error("SWEEP_TARGET_RELEASED");
    }
    const matches = log.sessions.filter((s) => s?.threadId === scope.controlThreadId);
    if (matches.length > 1) {
      throw new Error("INVALID_SWEEP_LOG_LINE");
    }
    const [control] = matches;
    if (
      !control ||
      control.providerId !== "pi-subagents" ||
      control.environmentId !== scope.environmentId ||
      !Number.isSafeInteger(log.time) ||
      log.time < afterMs ||
      !Number.isFinite(control.idleForMs) ||
      control.idleForMs < 1_800_000
    ) {
      return;
    }
    if (performance.now() - started >= timeoutMs) {
      fail("SWEEP_LOG_TIMEOUT");
      return;
    }
    close();
    resolve({
      log,
      raw,
      source: {
        ino: source.ino,
        path: file,
        sha256: createHash("sha256").update(frame).digest("hex"),
        uid: source.uid,
      },
    });
  };
  const checkpointState = async (handle, file, source) => {
    let state = states.get(file);
    if (state?.ino === source.ino && state.checkpoint?.length && source.size >= state.offset) {
      const bytes = Buffer.alloc(state.checkpoint.length);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, state.offset - bytes.length);
      readBytes += bytesRead;
      if (readBytes > 16 * 1024 * 1024) {
        throw new Error("SWEEP_LOG_BYTE_LIMIT");
      }
      if (bytesRead !== bytes.length || !bytes.equals(state.checkpoint)) {
        state = undefined;
      }
    }
    return state;
  };
  const scanDirectory = async (onChange) => {
    await checkDirectory();
    const result = await readdir(directory);
    const names = result.filter(filename);
    if (names.length > 32) {
      throw new Error("SWEEP_LOG_FILE_LIMIT");
    }
    for (const file of states.keys()) {
      if (!names.includes(path.basename(file))) {
        handles.get(file)?.close();
        handles.delete(file);
        states.delete(file);
      }
    }
    const scanFile = async (name) => {
      if (closed) {
        return false;
      }
      const file = path.join(directory, name);
      const entry = await lstat(file);
      if (!entry.isFile() || entry.uid !== process.getuid()) {
        throw new Error("INVALID_SWEEP_LOG_SOURCE");
      }
      if (closed) {
        return false;
      }
      const handle = await open(
        file,
        constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK,
      );
      try {
        let source = await handle.stat();
        await checkDirectory();
        if (closed) {
          return false;
        }
        validateLogFile(source);
        let state = await checkpointState(handle, file, source);
        if (!state || state.ino !== source.ino || source.size < state.offset) {
          handles.get(file)?.close();
          const h = watch(file, () => {
            onChange();
          });
          h.on("error", () => fail("SWEEP_LOG_WATCH_FAILED"));
          handles.set(file, h);
          // Drain bytes appended while the file watcher was arming.
          source = await handle.stat();
          await checkDirectory();
          validateLogFile(source);
          const offset = Math.max(0, source.size - 65_536);
          state = { ino: source.ino, offset, pending: Buffer.alloc(0), skipPrefix: offset > 0 };
          states.set(file, state);
        }
        const end = source.size;
        const readChunk = async () => {
          const chunk = Buffer.alloc(Math.min(65_536, end - state.offset));
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, state.offset);
          if (!bytesRead) {
            return false;
          }
          readBytes += bytesRead;
          if (readBytes > 16 * 1024 * 1024) {
            throw new Error("SWEEP_LOG_BYTE_LIMIT");
          }
          state.offset += bytesRead;
          state.checkpoint = Buffer.from(
            Buffer.concat([
              state.checkpoint ?? Buffer.alloc(0),
              chunk.subarray(0, bytesRead),
            ]).subarray(-64),
          );
          let bytes = Buffer.concat([state.pending, chunk.subarray(0, bytesRead)]);
          if (state.skipPrefix) {
            const newline = bytes.indexOf(10);
            if (newline === -1) {
              state.pending = Buffer.alloc(0);
              return true;
            }
            bytes = bytes.subarray(newline + 1);
            state.skipPrefix = false;
          }
          let from = 0;
          const inspectFrame = async (frame) => {
            if (frame.length > 32_768) {
              throw new Error("SWEEP_LOG_LINE_LIMIT");
            }
            let raw;
            try {
              raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame);
            } catch {
              throw new Error("INVALID_SWEEP_LOG_LINE");
            }
            if (raw.trim()) {
              await checkDirectory();
              if (!closed) {
                accept(raw, frame, file, source);
              }
            }
          };
          const frameReads = async function* frameReads() {
            let newline;
            while ((newline = bytes.indexOf(10, from)) >= 0) {
              if (closed) {
                break;
              }
              yield inspectFrame(bytes.subarray(from, newline));
              from = newline + 1;
            }
          };
          for await (const _ of frameReads()) {
            continue;
          }
          state.pending = Buffer.from(bytes.subarray(from));
          if (!closed && state.pending.length > 32_768) {
            throw new Error("SWEEP_LOG_LINE_LIMIT");
          }
          return true;
        };
        const chunks = async function* chunks() {
          while (state.offset < end) {
            if (closed) {
              break;
            }
            yield readChunk();
          }
        };
        for await (const hasMore of chunks()) {
          if (!hasMore) {
            break;
          }
        }
        return true;
      } finally {
        await handle.close();
      }
    };
    const files = async function* files() {
      for (const name of names) {
        yield scanFile(name);
      }
    };
    for await (const keepScanning of files()) {
      if (!keepScanning) {
        break;
      }
    }
  };
  const scan = () => {
    dirty = true;
    if (scanning || closed) {
      return Promise.resolve();
    }
    scanning = true;
    const work = Promise.withResolvers();
    const scanNext = async () => {
      dirty = false;
      try {
        await scanDirectory(scan);
      } catch (error) {
        const safe = [
          "INVALID_SWEEP_LOG_LINE",
          "SWEEP_TARGET_RELEASED",
          "INVALID_SWEEP_LOG_SOURCE",
          "SWEEP_LOG_FILE_LIMIT",
          "SWEEP_LOG_BYTE_LIMIT",
          "SWEEP_LOG_LINE_LIMIT",
        ];
        try {
          fail(safe.includes(error.message) ? error.message : "SWEEP_LOG_READ_FAILED");
          work.resolve();
        } catch (closeError) {
          work.reject(closeError);
        } finally {
          scanning = false;
        }
        return;
      }
      if (dirty && !closed) {
        void scanNext();
        return;
      }
      scanning = false;
      work.resolve();
    };
    void scanNext();
    return work.promise;
  };
  timer = setTimeout(() => fail("SWEEP_LOG_TIMEOUT"), timeoutMs);
  try {
    directorySource = await checkDirectory();
    if (!closed) {
      const h = watch(directory, () => {
        scan();
      });
      h.on("error", () => fail("SWEEP_LOG_WATCH_FAILED"));
      handles.set(directory, h);
      await scan();
    }
  } catch (error) {
    fail(error.message === "INVALID_SWEEP_LOG_SOURCE" ? error.message : "SWEEP_LOG_WATCH_FAILED");
  }
  return { close: () => fail("SWEEP_LOG_CLOSED"), receipt };
};
