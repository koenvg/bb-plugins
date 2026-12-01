import { useEffect, useState } from "react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import type { LineRequest } from "@bb-plugins/markdown-document";
import { createRoot } from "react-dom/client";
import { Reader } from "../reader";
import type { ReaderTarget, ReadResult } from "../source";
import report from "./fixtures/report.md?raw";
import navigation from "./fixtures/navigation.md?raw";
import "../app.css";
import "./preview.css";

const target: ReaderTarget = {
  path: "reports/workspace.md",
  source: {
    environmentId: "fixture",
    experimental_hostId: "fixture-host",
    kind: "workspace",
    projectId: "fixture",
    threadId: null,
  },
};
const params = new URLSearchParams(location.search);
let reads = 0;
let text;
if (params.get("document") === "navigation") {
  text = navigation;
} else if (params.get("document") === "footnotes") {
  text = `${
    params.get("headings") === "none" ? "" : "# Actual\r\n\r\n"
  }Text[^1] and repeated[^1]\r\n\r\n[^1]: Note é.\r\n`;
} else if (params.get("document") === "no-headings") {
  text = "Plain text without headings.\r\n" as const;
} else {
  text = report;
}
const readDocument = (): Promise<ReadResult> =>
  Promise.try(() => {
    document.documentElement.dataset.fixtureReads = String(reads + 1);
    if ((reads += 1) > 1 && params.get("refresh") === "error") {
      throw new Error("Fixture host disconnected. Retry when the host reconnects.");
    }
    return {
      kind: "ready",
      snapshot: {
        documentDirectory: "/fixture/reports",
        documentPath: "/fixture/reports/workspace.md",
        hostId: "fixture-host",
        rootPath: "/fixture",
        sha256: "fixture",
        sizeBytes: new TextEncoder().encode(text).length,
        target,
        text,
      },
    };
  });
const width = Number(params.get("width")) || 760;
document.documentElement.dataset.theme = params.get("theme") || "light";

const Original = () => <p>Bound BB preview placeholder. No plugin selection occurs.</p>;

// This event supplies new public line-range props, like a host navigation request.
const FixtureReader = ({ index = 0 }: { index?: number }) => {
  const [lineRange, setLineRange] = useState<LineRequest>(() =>
    params.has("start")
      ? { endLineNumber: Number(params.get("end")), startLineNumber: Number(params.get("start")) }
      : null,
  );
  useEffect(() => {
    const request = (event: Event) => {
      const { detail } = event as CustomEvent<{ reader?: number; range: LineRequest }>;
      if ((detail.reader ?? 0) === index) {
        setLineRange(detail.range);
      }
    };
    window.addEventListener("fixture-line-request", request);
    return () => window.removeEventListener("fixture-line-request", request);
  }, [index]);
  return (
    <Reader target={target} readDocument={readDocument} lineRange={lineRange} Original={Original} />
  );
};
// The reader's host icons need the public SDK runtime even in this direct-render fixture.
installTestPluginRuntime();
const root = document.querySelector("#root");
if (!root) {
  throw new Error("Missing preview root");
}
createRoot(root).render(
  <div className="fixture-layout">
    <aside className="fixture-outside" aria-label="Host style sentinel">
      <h2>Outside the reader</h2>
      <p>This text must keep the fixture host style.</p>
    </aside>
    <div
      className="fixture-panel"
      data-readers={params.get("readers")}
      style={{ maxWidth: "100%", width }}
    >
      <FixtureReader />
      {params.get("readers") === "2" && <FixtureReader index={1} />}
    </div>
  </div>,
);
