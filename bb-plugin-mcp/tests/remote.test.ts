import { fail as missingValue } from "node:assert/strict";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { request as httpRequest } from "node:http";
import { fixture, project } from "./fixtures.js";

let current: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await current?.close();
});
const setup = async function setup(options: Parameters<typeof fixture>[0] = {}) {
  current = await fixture(options);
  return current;
};
const call = { arguments: {}, name: "bb_list_projects" };

describe("authenticated HTTP boundary", () => {
  it("publishes cookie-free resource discovery and a usable OAuth challenge", async () => {
    const f = await setup();
    await Array.fromAsync(
      ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"],
      async (path) => {
        const response = await f.request(path);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          authorization_servers: [f.policy().issuer],
          bearer_methods_supported: ["header"],
          resource: "https://mcp.example.org/mcp",
          scopes_supported: ["bb.read", "bb.control"],
        });
      },
    );
    const rejected = await f.request();
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://mcp.example.org/.well-known/oauth-protected-resource/mcp"',
    );
    expect(f.list).not.toHaveBeenCalled();
  });

  it("uses a real MCP client for initialize, discovery, listing and reconnect", async () => {
    const f = await setup();
    await Array.fromAsync(Array.from({ length: 3 }), async () => {
      const client = await f.client();
      try {
        const tools = await client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toEqual([
          "bb_list_projects",
          "bb_list_providers",
          "bb_list_threads",
          "bb_get_thread",
          "bb_start_thread",
          "bb_send_message",
          "bb_stop_thread",
          "bb_get_operation",
        ]);
        expect(tools.tools[0].annotations?.readOnlyHint).toBe(true);
        const result = await client.callTool(call);
        expect(result.structuredContent).toEqual({
          nextCursor: null,
          projects: [
            { id: "proj_a", name: "Allowed" },
            { id: "proj_hidden", name: "Private" },
          ],
        });
      } finally {
        await client.close();
      }
    });
    expect(f.issuerCalls).toEqual(["/realm/.well-known/openid-configuration", "/keys"]);
    expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([
      "projects.list",
      "projects.list",
      "projects.list",
    ]);
  });

  it.each(["https://issuer.example.org/", "https://issuer.example.org/realm/"])(
    "authenticates a matching slash-ending issuer without changing metadata: %s",
    async (issuer) => {
      const f = await setup();
      f.change({ issuer });
      const metadata = await f.request("/.well-known/oauth-protected-resource/mcp");
      const result2 = await metadata.json();
      expect(result2.authorization_servers).toEqual([issuer]);
      const client = await f.client();
      try {
        const result3 = await client.callTool(call);
        expect(result3.structuredContent).toEqual({
          nextCursor: null,
          projects: [
            { id: "proj_a", name: "Allowed" },
            { id: "proj_hidden", name: "Private" },
          ],
        });
      } finally {
        await client.close();
      }
      expect(f.issuerCalls).toEqual([
        issuer.endsWith("/realm/")
          ? "/realm/.well-known/openid-configuration"
          : "/.well-known/openid-configuration",
        "/keys",
      ]);
      const reads = f.list.mock.calls.length;
      const mismatch = await f.token({ iss: issuer.slice(0, -1) });
      const result4 = await f.rpc("tools/call", call, mismatch);
      expect(result4.status).toBe(401);
      expect(f.list.mock.calls).toHaveLength(reads);
    },
  );

  it("pages at most 50 ID/name records across all projects and applies live project deletion", async () => {
    const f = await setup();
    const records = Array.from({ length: 65 }, (_, i) => ({
      ...project(`proj_${String(i).padStart(3, "0")}`),
      secret: "private SDK field",
    }));
    f.list.mockResolvedValue([...records, project("proj_hidden", "Hidden")]);
    const client = await f.client();
    try {
      const result5 = await client.callTool(call);
      const first = result5.structuredContent as {
        projects: unknown[];
        nextCursor: string;
      };
      expect(first.projects).toHaveLength(50);
      expect(first.nextCursor).toBe("50");
      const result6 = await client.callTool({
        arguments: { cursor: first.nextCursor },
        name: call.name,
      });
      const second = result6.structuredContent as { projects: unknown[]; nextCursor: null };
      expect(second.projects).toHaveLength(16);
      expect(second.nextCursor).toBeNull();
      expect(JSON.stringify([first, second])).not.toMatch(/secret|private SDK field/u);
      expect(second.projects.at(-1)).toEqual({ id: "proj_hidden", name: "Hidden" });
      f.list.mockResolvedValue([]);
      const calls = f.list.mock.calls.length;
      const result7 = await client.callTool(call);
      expect(result7.structuredContent).toEqual({
        nextCursor: null,
        projects: [],
      });
      expect(f.list.mock.calls).toHaveLength(calls + 1);
      f.change({ controlEnabled: true });
      const tools2 = await client.listTools();
      expect(tools2.tools).toHaveLength(8);
      const write = await client.callTool({
        arguments: { projectId: "proj_a" },
        name: "bb_start_thread",
      });
      expect(write.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it.each([
    ["issuer", { iss: "https://wrong.example.org" }],
    ["audience", { aud: "https://other.example.org/mcp" }],
    ["owner", { sub: "not-owner" }],
    ["expired", { exp: 1 }],
    ["not yet valid", { nbf: 9_999_999_999 }],
    ["scope", { scope: "bb.control" }],
    ["missing scope", { scope: undefined }],
  ])("rejects %s tokens before any BB operation", async (_name, claims) => {
    const f = await setup();
    const response = await f.rpc("tools/call", call, await f.token(claims));
    expect([401, 403]).toContain(response.status);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("rejects forged, wrong-algorithm, unsigned and missing-expiry credentials", async () => {
    const f = await setup();
    const other = await generateKeyPair("RS256");
    const hs = await new SignJWT({
      aud: `${f.policy().publicOrigin}/mcp`,
      exp: 9_999_999_999,
      iss: f.policy().issuer,
      scope: "bb.read",
      sub: "owner-1",
    })
      .setProtectedHeader({ alg: "HS256", kid: "fixture" })
      .sign(new Uint8Array(32));
    const noExpiry = await new SignJWT({
      aud: `${f.policy().publicOrigin}/mcp`,
      iss: f.policy().issuer,
      scope: "bb.read",
      sub: "owner-1",
    })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .sign(f.signingKey);
    await Array.fromAsync(
      [await f.token({}, other.privateKey), hs, "e30.e30.", noExpiry, "BB_PLUGIN_TOKEN"],
      async (token) => {
        const result8 = await f.rpc("tools/call", call, token);
        expect(result8.status).toBe(401);
      },
    );
    expect(f.list).not.toHaveBeenCalled();
    expect(JSON.stringify(f.logs)).not.toContain(hs);
  });

  it("ignores key URLs in token headers and rejects URL credentials", async () => {
    const f = await setup();
    const credential = await f.token({}, undefined, {
      jku: "https://attacker.example.org/jwks",
      x5u: "https://attacker.example.org/cert",
    });
    const result9 = await f.rpc("tools/call", call, credential);
    expect(result9.status).toBe(200);
    expect(f.issuerCalls).toEqual(["/realm/.well-known/openid-configuration", "/keys"]);
    const result10 = await f.request(`/mcp?access_token=${credential}`);
    expect(result10.status).toBe(400);
    expect(JSON.stringify(f.logs)).not.toContain(credential);
  });

  it("checks live owner, issuer and access policy on subsequent protected requests", async () => {
    const f = await setup();
    const credential = await f.token();
    const result11 = await f.rpc("tools/list", {}, credential);
    expect(result11.status).toBe(200);
    f.change({ owner: "someone-else" });
    const result12 = await f.rpc("tools/call", call, credential);
    expect(result12.status).toBe(401);
    f.change({ issuer: "https://new-issuer.example.org", owner: "owner-1" });
    const result13 = await f.rpc("tools/call", call, credential);
    expect(result13.status).toBe(401);
    f.change({ remoteEnabled: false });
    const result14 = await f.rpc("tools/call", call, credential);
    expect(result14.status).toBe(503);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("returns protocol errors, accepts notifications and needs no prior session", async () => {
    const f = await setup();
    const result15 = await f.rpc("tools/list");
    expect(result15.status).toBe(200);
    const malformed = await f.request("/mcp", {
      body: "{",
      headers: { authorization: "Bearer " + (await f.token()), "content-type": "application/json" },
      method: "POST",
    });
    expect(malformed.status).toBe(400);
    const result16 = await f.rpc("tools/list", {}, undefined, {
      "mcp-protocol-version": "1900-01-01",
    });
    expect(result16.status).toBe(400);
    const result17 = await f.rpc("missing");
    expect(result17.status).toBe(200);
    const result36 = await f.rpc("missing");
    const result18 = await result36.json();
    expect(result18.error.code).toBe(-32_601);
    await Array.fromAsync(
      [{ limit: 51 }, { cursor: "../private" }, { extra: true }],
      async (arguments_) => {
        const result19 = await f.rpc("tools/call", { arguments: arguments_, name: call.name });
        const result = await result19.json();
        expect(result.result.isError).toBe(true);
      },
    );
    expect(f.list).not.toHaveBeenCalled();
    await Array.fromAsync(["GET", "DELETE", "PUT"], async (method) => {
      const result20 = await f.request("/mcp", {
        headers: { accept: "text/event-stream", authorization: `Bearer ${await f.token()}` },
        method,
      });
      expect(result20.status).toBe(405);
    });
    const result21 = await f.request("/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${await f.token()}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(result21.status).toBe(202);
  });

  it("denies hostile hosts/origins and never forwards BB admin paths", async () => {
    const f = await setup();
    const result22 = await f.request("/api/v1/projects");
    expect(result22.status).toBe(404);
    const result23 = await f.request("/mcp", {
      headers: { host: "evil.example.org", "x-forwarded-host": "mcp.example.org" },
    });
    expect(result23.status).toBe(403);
    const result24 = await f.request("/mcp", { headers: { origin: "https://evil.example.org" } });
    expect(result24.status).toBe(403);
    const response = await f.request("/.well-known/oauth-protected-resource/mcp", {
      headers: {
        forwarded: "host=evil.example.org",
        "x-forwarded-host": "evil.example.org",
        "x-forwarded-proto": "http",
      },
    });
    const result25 = await response.json();
    expect(result25.resource).toBe("https://mcp.example.org/mcp");
    expect(f.list).not.toHaveBeenCalled();
  });

  it("bounds both declared and streamed bodies", async () => {
    const f = await setup();
    const credential = await f.token();
    const result26 = await f.request("/mcp", {
      body: "x".repeat(65_537),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(result26.status).toBe(413);
    const status = await (() => {
      const { promise: pendingPromise, resolve, reject } = Promise.withResolvers<number>();
      try {
        const request = httpRequest(
          f.local + "/mcp",
          {
            headers: {
              authorization: "Bearer " + credential,
              "content-type": "application/json",
              host: "mcp.example.org",
              "transfer-encoding": "chunked",
            },
            method: "POST",
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? missingValue("Expected response.statusCode"));
          },
        );
        request.on("error", reject);
        request.write("x".repeat(40_000));
        request.end("x".repeat(30_000));
      } catch (error) {
        reject(error);
      }
      return pendingPromise;
    })();
    expect(status).toBe(413);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("rate limits requests without trusting proxy IP headers", async () => {
    const f = await setup({ perMinute: 2 });
    await Array.fromAsync(Array.from({ length: 2 }), async () => {
      const result37 = await f.request("/.well-known/oauth-protected-resource/mcp");
      expect(result37.status).toBe(200);
    });
    const response = await f.request("/.well-known/oauth-protected-resource/mcp", {
      headers: { "x-forwarded-for": "different" },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
  });

  it("limits concurrent work, times out stalled BB calls and hides late output", async () => {
    const f = await setup({ concurrent: 1, deadlineMs: 150 });
    let release!: (value: ReturnType<typeof project>[]) => void;
    f.list.mockImplementationOnce(() => {
      const { promise: pendingPromise2, resolve } =
        Promise.withResolvers<Parameters<NonNullable<typeof release>>[0]>();
      release = resolve;
      return pendingPromise2;
    });
    const pending = f.rpc("tools/call", call);
    await expect.poll(() => f.list.mock.calls.length).toBe(1);
    const result27 = await f.rpc("tools/list");
    expect(result27.status).toBe(503);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.text()).not.toContain("Private");
    const result28 = await f.rpc("tools/call", call);
    const stillBusy = await result28.json();
    expect(stillBusy.result.isError).toBe(true);
    expect(f.list).toHaveBeenCalledTimes(1);
    release([project("proj_a", "Private late output")]);
    await (() => {
      const { promise: pendingPromise3, resolve, reject: fail3 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 30);
      } catch (error) {
        fail3(error);
      }
      return pendingPromise3;
    })();
    expect(JSON.stringify(f.logs)).not.toContain("Private");
    const result29 = await f.rpc("tools/list");
    expect(result29.status).toBe(200);
  });

  it("rechecks the owner during an in-flight read and hides SDK errors/oversized output", async () => {
    const f = await setup();
    f.list.mockImplementationOnce(() =>
      Promise.try(() => {
        f.change({ owner: "revoked-owner" });
        return [project("proj_a", "Private")];
      }),
    );
    const result30 = await f.rpc("tools/call", call);
    const result = await result30.json();
    expect(result.result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("Private");
    f.change({ owner: "owner-1" });
    f.list.mockRejectedValueOnce(new Error("TOKEN and project secret"));
    const result31 = await f.rpc("tools/call", call);
    const error = await result31.text();
    expect(error).toContain("PROJECTS_UNAVAILABLE");
    expect(error).not.toContain("secret");
    f.list.mockResolvedValueOnce([project("proj_a", "x".repeat(65_537))]);
    const result32 = await f.rpc("tools/call", call);
    expect(await result32.text()).toContain("PROJECTS_UNAVAILABLE");
    expect(JSON.stringify(f.logs)).not.toMatch(/TOKEN|secret|Private/);
  });

  it("releases its port repeatedly and closes active requests without a BB mutation", async () => {
    const f = await setup();
    await Array.fromAsync(Array.from({ length: 5 }), async () => {
      await f.access.close();
      await expect(f.request()).rejects.toThrow();
      expect(f.access.status().listener).toBe("stopped");
      await f.access.start();
      const result33 = await f.request("/.well-known/oauth-protected-resource/mcp");
      expect(result33.status).toBe(200);
    });
    expect(f.host.harness.inspection.sdk.calls).toEqual([]);
  });

  it("closes transports during an active read and can rebind without waiting for BB", async () => {
    const f = await setup();
    let release!: (value: ReturnType<typeof project>[]) => void;
    f.list.mockImplementationOnce(() => {
      const { promise: pendingPromise4, resolve } =
        Promise.withResolvers<Parameters<NonNullable<typeof release>>[0]>();
      release = resolve;
      return pendingPromise4;
    });
    const pending = f.rpc("tools/call", call);
    await expect.poll(() => f.list.mock.calls.length).toBe(1);
    await f.access.close();
    const response = await pending;
    expect([503]).toContain(response.status);
    await expect(f.request()).rejects.toThrow();
    await f.access.start();
    const result34 = await f.request("/.well-known/oauth-protected-resource/mcp");
    expect(result34.status).toBe(200);
    release([project("proj_a", "Old output")]);
    expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual(["projects.list"]);
    expect(JSON.stringify(f.logs)).not.toContain("Old output");
  });

  it("refuses an oversized response and a wrong content type", async () => {
    const f = await setup({ responseBytes: 100 });
    const result35 = await f.rpc("tools/list");
    expect(result35.status).toBe(500);
    const response = await f.request("/mcp", {
      body: "{}",
      headers: { authorization: "Bearer " + (await f.token()), "content-type": "text/plain" },
      method: "POST",
    });
    expect(response.status).toBe(415);
    expect(f.list).not.toHaveBeenCalled();
  });
});
