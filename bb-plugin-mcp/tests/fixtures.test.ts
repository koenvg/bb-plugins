import { expect, it, vi } from "vitest";
import { fixture } from "./fixtures.js";

it("starts an authenticated fixture without per-test RSA key generation", async () => {
  const generate = vi
    .spyOn(crypto.subtle, "generateKey")
    .mockRejectedValue(new Error("Key generation unavailable"));
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    f = await fixture();
    const reply = await f.rpc("tools/call", { arguments: {}, name: "bb_list_projects" });
    expect(reply.status).toBe(200);
    const result2 = await reply.json();
    expect(result2.result.structuredContent.projects).toEqual([
      { id: "proj_a", name: "Allowed" },
      { id: "proj_hidden", name: "Private" },
    ]);
    expect(generate).not.toHaveBeenCalled();
  } finally {
    generate.mockRestore();
    await f?.close();
  }
});

it("holds distinct OS-assigned listener ports for concurrent fixtures", async () => {
  const fixtures = await Promise.all(Array.from({ length: 8 }, () => fixture()));
  try {
    const ports = fixtures.map((f) => f.policy().port);
    expect(new Set(ports).size).toBe(fixtures.length);
    await Array.fromAsync(fixtures, async (f) => {
      expect(f.access.status()).toMatchObject({ listener: "listening", port: f.policy().port });
      expect(f.policy().port).toBeGreaterThanOrEqual(1024);
      expect(f.local).toBe(`http://127.0.0.1:${f.policy().port}`);
      const result3 = await f.request("/.well-known/oauth-protected-resource/mcp");
      expect(result3.status).toBe(200);
      expect(f.host.harness.inspection.sdk.calls).toEqual([]);
    });
  } finally {
    await Promise.all(fixtures.map((f) => f.close()));
  }
});

it("keeps issuer key changes local to each fixture", async () => {
  const [changed, unchanged] = await Promise.all([fixture(), fixture()]);
  try {
    changed.issuerKeys.keys[0].kid = "rotated";
    const request = { arguments: {}, name: "bb_list_projects" };
    const result4 = await changed.rpc("tools/call", request);
    expect(result4.status).toBe(401);
    const reply = await unchanged.rpc("tools/call", request);
    expect(reply.status).toBe(200);
    const result5 = await reply.json();
    expect(result5.result.structuredContent.projects).toEqual([
      { id: "proj_a", name: "Allowed" },
      { id: "proj_hidden", name: "Private" },
    ]);
  } finally {
    await Promise.all([changed.close(), unchanged.close()]);
  }
});

it("retains the fixture connection port across restart", async () => {
  const f = await fixture();
  try {
    const port = f.policy().port;
    await f.restart();
    expect(f.policy().port).toBe(port);
    expect(f.access.status()).toMatchObject({ listener: "listening", port });
    const result6 = await f.request("/.well-known/oauth-protected-resource/mcp");
    expect(result6.status).toBe(200);
    expect(f.host.harness.inspection.sdk.calls).toEqual([]);
  } finally {
    await f.close();
  }
});
