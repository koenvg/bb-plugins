import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture } from "./fixtures.js";
import { operationMigration } from "../operations.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});

it("upgrades the BBP-81 ledger without replaying accepted or unresolved starts", async () => {
  const input = { operationKey: "legacy", projectId: "proj_a", prompt: "Legacy fixture" };
  f = await fixture({}, {}, (host) => {
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, [operationMigration]);
    const hash = createHash("sha256")
      .update(JSON.stringify(["proj_a", "Legacy fixture", null]))
      .digest("hex");
    for (const state of ["accepted", "unknown"]) {
      db.prepare("INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        `legacy-${state}`,
        "https://issuer.example.org/realm",
        "owner-1",
        "bb_start_thread",
        state === "accepted" ? "legacy" : "unresolved",
        hash,
        "proj_a",
        state === "accepted" ? "thr_legacy" : null,
        state,
        null,
        Date.now(),
        Date.now(),
        "old-generation",
      );
    }
  });
  f.change({ controlEnabled: true });
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_legacy", projectId: "proj_a" })),
  );
  const credential = await f.token({ scope: "bb.read bb.control" });
  await Array.fromAsync(["accepted", "unknown"], async (state) => {
    const result2 = await f.rpc(
      "tools/call",
      {
        arguments: { ...input, operationKey: state === "accepted" ? "legacy" : "unresolved" },
        name: "bb_start_thread",
      },
      credential,
    );
    const result = await result2.json();
    expect(result.result.structuredContent).toMatchObject({
      operationId: `legacy-${state}`,
      state,
    });
    expect(result.result.structuredContent).not.toHaveProperty("delivery");
    await Array.fromAsync(["project-folder", "worktree"], async (workspace) => {
      const result3 = await f.rpc(
        "tools/call",
        {
          arguments: {
            ...input,
            operationKey: state === "accepted" ? "legacy" : "unresolved",
            workspace,
          },
          name: "bb_start_thread",
        },
        credential,
      );
      const conflict = await result3.json();
      expect(conflict.result.content).toEqual([{ text: "OPERATION_CONFLICT", type: "text" }]);
    });
  });
  expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual(["threads.get"]);
});
