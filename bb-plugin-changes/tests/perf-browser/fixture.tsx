import { createRoot } from "react-dom/client";
import { WorkerPoolContextProvider } from "@pierre/diffs/react";
import { ChangesTab } from "../../ui/changes-tab";

const counters = {
  batches: {} as Record<string, number>,
  calls: {} as Record<string, number>,
  pending: 0,
  starts: {} as Record<string, number>,
};
const globals = globalThis as unknown as {
  __perf: typeof counters;
  __rpc: Record<string, unknown>;
};
globals.__perf = counters;
const rpc = async (method: string, input: { paths?: string[]; file?: { path: string } }) => {
  counters.batches[method] = (counters.batches[method] ?? 0) + 1;
  const keys = input.paths ?? [input.file?.path ?? ""];
  for (const path of keys) {
    const key = `${method}:${path}`;
    counters.starts[key] ??= performance.now();
    counters.calls[key] = (counters.calls[key] ?? 0) + 1;
  }
  counters.pending += 1;
  try {
    const response = await fetch(`rpc/${method}`, { body: JSON.stringify(input), method: "POST" });
    if (!response.ok) {
      throw new Error(await response.text());
    }
    return await response.json();
  } finally {
    counters.pending -= 1;
  }
};

globals.__rpc = {
  getChanges: () => rpc("getChanges", {}),
  getPatches: (input: { paths: string[] }) => rpc("getPatches", input),
  getTextContext: (input: { file: { path: string } }) => rpc("getTextContext", input),
  getViewed: () => Promise.resolve({ kind: "ok", marks: {} }),
};

const rootElement = document.querySelector("#root");
if (rootElement === null) {
  throw new Error("Missing #root element");
}
createRoot(rootElement).render(
  <WorkerPoolContextProvider
    poolOptions={{ poolSize: 4, workerFactory: () => new Worker("/worker.js", { type: "module" }) }}
    highlighterOptions={{ theme: { dark: "pierre-dark", light: "pierre-light" } }}
  >
    <ChangesTab threadId="thr_perf" />
  </WorkerPoolContextProvider>,
);
