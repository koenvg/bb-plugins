import { afterEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTPayload } from "jose";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { authenticator } from "../auth.js";
import { fixture } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  vi.restoreAllMocks();
  await f?.close();
});
const setup = async function setup() {
  f = await fixture({}, {}, undefined, "cloudflare-access");
  return f;
};
const claims = function claims(): JWTPayload {
  return {
    aud: f.policy().accessAudience,
    exp: Math.floor(Date.now() / 1000) + 900,
    iss: f.policy().issuer,
    sub: f.policy().owner,
    type: "app",
  };
};
const signed = function signed(changes: Record<string, unknown> = {}) {
  return Promise.try(() => {
    return new SignJWT({ ...claims(), ...changes })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .sign(f.signingKey);
  });
};
const start = { operationKey: "access-start", projectId: "proj_a", prompt: "Synthetic work only" };
const call = async function call(name: string, args: object, token?: string) {
  const result30 = await f.rpc("tools/call", { arguments: args, name }, token);
  const result2 = await result30.json();
  return result2.result;
};
const unavailable = function unavailable(result: unknown) {
  expect(result).toMatchObject({
    content: [{ text: "OPERATION_UNAVAILABLE", type: "text" }],
    isError: true,
  });
};
const defaults = function defaults() {
  return {
    model: "fixture-model",
    permissionMode: "accept-edits" as const,
    providerId: "fixture",
    reasoningLevel: "medium" as const,
    serviceTier: "default" as const,
  };
};
const stubStart = function stubStart() {
  const spawn = vi.fn<typeof f.host.bb.sdk.threads.spawn>(() =>
    Promise.try(() => makeThreadResponse({ id: "thr_cf", projectId: "proj_a" })),
  );
  const readDefaults = vi.fn(() => Promise.try(() => defaults()));
  f.host.harness.sdk.stub("threads.spawn", spawn);
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", readDefaults);
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_cf", projectId: "proj_a" })),
  );
  return { readDefaults, spawn };
};

it("uses the official MCP client and exact app assertion for reads, with truthful annotations", async () => {
  await setup();
  const client = await f.client();
  try {
    const result3 = await client.callTool({ arguments: {}, name: "bb_list_projects" });
    expect(result3.structuredContent).toEqual({
      nextCursor: null,
      projects: [
        { id: "proj_a", name: "Allowed" },
        { id: "proj_hidden", name: "Private" },
      ],
    });
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "bb_start_thread")).toMatchObject({
      annotations: { destructiveHint: true, readOnlyHint: false },
      description: expect.stringContaining("local read-control permission"),
    });
    expect(tools.find((t) => t.name === "bb_get_operation")?.annotations?.readOnlyHint).toBe(true);
    expect(f.issuerCalls).toEqual(["/cdn-cgi/access/certs"]);
  } finally {
    await client.close();
  }
});

it("keeps the OAuth discovery issuer separate and does not advertise invented scopes", async () => {
  await setup();
  const response = await f.request("/.well-known/oauth-protected-resource/mcp");
  expect(await response.json()).toEqual({
    authorization_servers: ["https://oauth.example.net"],
    bearer_methods_supported: ["header"],
    resource: "https://mcp.example.org/mcp",
  });
  const denial = await f.request();
  expect(denial.status).toBe(401);
  expect(denial.headers.get("www-authenticate")).not.toContain("bb.read");
  expect(f.host.harness.inspection.sdk.calls).toEqual([]);
});

it.each([
  { sub: "another-owner" },
  { sub: "" },
  { aud: "bb-admin-app" },
  { aud: ["local-share-app"] },
  { iss: "https://attacker.example.net" },
  { type: "org" },
  { type: undefined },
  { exp: 1 },
  { exp: undefined },
  { sub: undefined },
  { iss: undefined },
  { aud: undefined },
  { nbf: Math.floor(Date.now() / 1000) + 3600 },
  { iat: Math.floor(Date.now() / 1000) + 3600 },
  { iat: "invalid" },
  { exp: "invalid" },
  { nbf: "invalid" },
  { common_name: "service-token-client", sub: "" },
])("refuses invalid signed application claims without any BB calls: %j", async (changes) => {
  await setup();
  const token = await signed(changes);
  const result4 = await f.rpc("tools/list", {}, token);
  expect(result4.status).toBe(401);
  expect(f.host.harness.inspection.sdk.calls).toEqual([]);
  expect(JSON.stringify(f.logs)).not.toContain(token);
});

it("refuses unknown keys, wrong signatures, unsigned tokens and wrong algorithms", async () => {
  await setup();
  const other = await generateKeyPair("RS256");
  const tokens = [
    await f.token({}, other.privateKey),
    await f.token({}, f.signingKey, { kid: "unknown" }),
    await f.token({}, f.signingKey, { kid: undefined }),
    await new SignJWT(claims())
      .setProtectedHeader({ alg: "HS256", kid: "fixture" })
      .sign(new Uint8Array(32)),
    Buffer.from(JSON.stringify({ alg: "none", kid: "fixture" })).toString("base64url") +
      "." +
      Buffer.from(JSON.stringify(claims())).toString("base64url") +
      ".",
  ];
  await Array.fromAsync(tokens, async (token) => {
    const result31 = await f.rpc("tools/list", {}, token);
    expect(result31.status).toBe(401);
  });
  expect(f.host.harness.inspection.sdk.calls).toEqual([]);
});

it("never falls back to bearer, cookies, forwarding claims or a combined assertion", async () => {
  await setup();
  const valid = await f.token();
  await Array.fromAsync(
    [
      { authorization: "Bearer " + valid },
      { cookie: "CF_Authorization=" + valid },
      { "cf-access-authenticated-user-email": "owner@example.net", "x-forwarded-user": "owner-1" },
      { "cf-access-jwt-assertion": valid + ", " + valid },
      { "cf-access-jwt-assertion": "malformed" },
      { "cf-access-jwt-assertion": "a".repeat(8193) },
    ] as Record<string, string>[],
    async (headers) => {
      const result32 = await f.request("/mcp", { headers });
      expect(result32.status).toBe(401);
    },
  );
  expect(f.host.harness.inspection.sdk.calls).toEqual([]);
  f.change({ authMode: "bearer-jwt" });
  const result5 = await f.request("/mcp", { headers: { "cf-access-jwt-assertion": valid } });
  expect(result5.status).toBe(401);
  const bearer = await f.token();
  const result6 = await f.rpc("tools/list", {}, bearer, { "cf-access-jwt-assertion": "invalid" });
  expect(result6.status).toBe(200);
  expect(f.issuerCalls).toContain("/.well-known/openid-configuration");
});

it("ignores token-selected key URLs and caches only trusted configured key sources", async () => {
  await setup();
  const token = await f.token({}, f.signingKey, {
    jku: "https://attacker.invalid/keys",
    x5u: "https://attacker.invalid/cert",
  });
  const result7 = await f.rpc("tools/list", {}, token);
  expect(result7.status).toBe(200);
  const result8 = await f.rpc("tools/list", {}, token);
  expect(result8.status).toBe(200);
  expect(f.issuerCalls).toEqual(["/cdn-cgi/access/certs"]);
  const identity = await authenticator(() =>
    Promise.try(() => new Response(JSON.stringify(f.issuerKeys))),
  )({ "cf-access-jwt-assertion": token }, f.policy(), f.policy());
  expect(identity).toEqual({
    audience: "dedicated-app",
    expiresAt: expect.any(Number),
    issuer: f.policy().issuer,
    mode: "cloudflare-access",
    owner: "owner-1",
    permissions: ["read"],
  });
  expect(JSON.stringify(identity)).not.toContain(token);
  expect(identity).not.toHaveProperty("scopes");
});

it("accepts current/previous keys after bounded cache expiry and refuses unavailable/oversized keys", async () => {
  await setup();
  const previous = await signed();
  const result9 = await f.rpc("tools/list", {}, previous);
  expect(result9.status).toBe(200);
  const next = await generateKeyPair("RS256");
  f.issuerKeys.keys.push({
    ...(await exportJWK(next.publicKey)),
    alg: "RS256",
    kid: "rotated",
    use: "sig",
  });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300001);
  const current = await f.token({}, next.privateKey, { kid: "rotated" });
  const result10 = await f.rpc("tools/list", {}, current);
  expect(result10.status).toBe(200);
  const result11 = await f.rpc("tools/list", {}, previous);
  expect(result11.status).toBe(200);
  expect(f.issuerCalls).toEqual(["/cdn-cgi/access/certs", "/cdn-cgi/access/certs"]);
  vi.restoreAllMocks();
  await Array.fromAsync(
    [
      new Response("{}", { status: 503 }),
      new Response("x".repeat(32769)),
      new Response("bad-json"),
    ],
    async (response) => {
      const fetcher = vi.fn<typeof fetch>((_url, init) =>
        Promise.try(() => {
          expect(init?.redirect).toBe("error");
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          return response;
        }),
      );
      await expect(
        authenticator(fetcher)({ "cf-access-jwt-assertion": previous }, f.policy(), f.policy()),
      ).rejects.toThrow();
      expect(fetcher.mock.calls[0]?.[0].toString()).toBe(
        "https://issuer.example.org/cdn-cgi/access/certs",
      );
    },
  );
});

it.each([
  { accessPermission: "read" as const, controlEnabled: true },
  { accessPermission: "read-control" as const, controlEnabled: false },
])("requires both explicit app control permission and local control: %j", async (policy) => {
  await setup();
  f.change(policy);
  const token = await f.token({ permissions: ["control"], scope: "bb.read bb.control" });
  await Array.fromAsync(
    [
      ["bb_start_thread", start],
      ["bb_send_message", { message: "Synthetic", operationKey: "cf-send", threadId: "thr_cf" }],
      ["bb_stop_thread", { operationKey: "cf-stop", threadId: "thr_cf" }],
    ] as const,
    async ([name, args]) => {
      unavailable(await call(name, args, token));
    },
  );
  expect(f.host.harness.inspection.sdk.calls).toEqual([]);
});

it("shares the local owner/app permission across grants and protects cached results and persisted keys", async () => {
  await setup();
  const firstGrant = await signed({ nonce: "grant-one" });
  const secondGrant = await signed({ nonce: "grant-two" });
  const { spawn } = stubStart();
  f.change({ controlEnabled: true });
  unavailable(await call("bb_start_thread", start, firstGrant));
  unavailable(await call("bb_start_thread", start, secondGrant));
  expect(spawn).not.toHaveBeenCalled();
  f.change({ accessPermission: "read-control" });
  const result12 = await call("bb_start_thread", start, firstGrant);
  const accepted = result12.structuredContent;
  expect(accepted).toMatchObject({ state: "accepted", threadId: "thr_cf" });
  const result13 = await call("bb_start_thread", start, secondGrant);
  expect(result13.structuredContent).toEqual(accepted);
  expect(spawn).toHaveBeenCalledTimes(1);
  f.change({ accessPermission: "read", controlEnabled: false });
  unavailable(await call("bb_start_thread", start, firstGrant));
  const result14 = await call(
    "bb_get_operation",
    { operationId: accepted.operationId },
    secondGrant,
  );
  expect(result14.structuredContent).toEqual(accepted);
  await f.restart();
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_cf", projectId: "proj_a" })),
  );
  const result15 = await call(
    "bb_get_operation",
    { operationId: accepted.operationId },
    firstGrant,
  );
  expect(result15.structuredContent).toEqual(accepted);
  f.change({ accessPermission: "read-control", controlEnabled: true });
  const result16 = await call("bb_start_thread", start, secondGrant);
  expect(result16.structuredContent).toEqual(accepted);
  expect(
    f.host.harness.inspection.sdk.calls.filter((c) => c.path === "threads.spawn"),
  ).toHaveLength(0);
});

it.each(["bb_send_message", "bb_stop_thread"])(
  "keeps ordinary BB arguments and duplicate guards for %s",
  async (name) => {
    await setup();
    f.change({ accessPermission: "read-control", controlEnabled: true });
    f.host.harness.sdk.stub("threads.get", () =>
      Promise.try(() => makeThreadResponse({ id: "thr_cf", projectId: "proj_a" })),
    );
    f.host.harness.sdk.stub("threads.queuedMessages.list", () => Promise.try(() => []));
    f.host.harness.sdk.stub("threads.interactions.list", () => Promise.try(() => []));
    f.host.harness.sdk.stub("threads.send", () =>
      Promise.try(() => ({ delivery: "sent", ok: true })),
    );
    f.host.harness.sdk.stub("threads.stop", () => Promise.try(() => ({ ok: true })));
    const args = {
      operationKey: name + "-1",
      threadId: "thr_cf",
      ...(name === "bb_send_message" ? { message: "Synthetic" } : {}),
    };
    const result17 = await call(name, args);
    const accepted = result17.structuredContent;
    expect(accepted.state).toBe("accepted");
    const result18 = await call(name, args);
    expect(result18.structuredContent).toEqual(accepted);
    const dispatch = f.host.harness.inspection.sdk.calls.filter(
      (c) => c.path === (name === "bb_send_message" ? "threads.send" : "threads.stop"),
    );
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.args[0]).toEqual(
      name === "bb_send_message"
        ? {
            input: [{ mentions: [], text: "Synthetic", type: "text" }],
            mode: "auto",
            threadId: "thr_cf",
          }
        : { threadId: "thr_cf" },
    );
  },
);

it.each([
  { accessPermission: "read" as const },
  { controlEnabled: false },
  { accessAudience: "another-app" },
  { authMode: "bearer-jwt" as const },
  { owner: "other-owner" },
  { issuer: "https://other.example.net" },
  { remoteEnabled: false },
])("rechecks current policy after awaited defaults before dispatch: %j", async (loss) => {
  await setup();
  f.change({ accessPermission: "read-control", controlEnabled: true });
  const { spawn, readDefaults } = stubStart();
  let resolve!: (value: ReturnType<typeof defaults>) => void;
  readDefaults.mockImplementation(() => {
    const { promise: pendingPromise, resolve: yes } =
      Promise.withResolvers<Parameters<NonNullable<typeof resolve>>[0]>();
    resolve = yes;
    return pendingPromise;
  });
  const pending = call("bb_start_thread", start);
  await expect.poll(() => readDefaults.mock.calls.length).toBe(1);
  f.change(loss);
  resolve(defaults());
  unavailable(await pending);
  expect(spawn).not.toHaveBeenCalled();
});

it.each([
  { accessAudience: "other-app" },
  { authMode: "bearer-jwt" as const },
  { owner: "other-owner" },
])("discards project content when authenticated access changes during a read: %j", async (loss) => {
  await setup();
  let resolve!: (value: Awaited<ReturnType<typeof f.list>>) => void;
  f.list.mockImplementation(() => {
    const { promise: pendingPromise2, resolve: yes } =
      Promise.withResolvers<Parameters<NonNullable<typeof resolve>>[0]>();
    resolve = yes;
    return pendingPromise2;
  });
  const pending = call("bb_list_projects", {});
  await expect.poll(() => f.list.mock.calls.length).toBe(1);
  f.change(loss);
  resolve([]);
  expect(await pending).toMatchObject({
    content: [{ text: "PROJECTS_UNAVAILABLE", type: "text" }],
    isError: true,
  });
});

it.each([
  { accessPermission: "read" as const },
  { controlEnabled: false },
  { accessAudience: "other-app" },
  { authMode: "bearer-jwt" as const },
  { owner: "other-owner" },
  { issuer: "https://other.example.net" },
])("rechecks policy after awaited membership before a cached mutation reply: %j", async (loss) => {
  await setup();
  f.change({ accessPermission: "read-control", controlEnabled: true });
  const { spawn } = stubStart();
  const result19 = await call("bb_start_thread", start);
  expect(result19.structuredContent.state).toBe("accepted");
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => {
      f.change(loss);
      return makeThreadResponse({ id: "thr_cf", projectId: "proj_a" });
    }),
  );
  unavailable(await call("bb_start_thread", start));
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("keeps the issuer/owner/tool/key ledger identity across an explicit mode change", async () => {
  await setup();
  f.change({ accessPermission: "read-control", controlEnabled: true });
  const { spawn } = stubStart();
  const result20 = await call("bb_start_thread", start);
  const accepted = result20.structuredContent;
  f.change({ authMode: "bearer-jwt" });
  const result21 = await call(
    "bb_start_thread",
    start,
    await f.token({ scope: "bb.read bb.control" }),
  );
  expect(result21.structuredContent).toEqual(accepted);
  f.change({ authMode: "cloudflare-access" });
  const result22 = await call("bb_start_thread", start);
  expect(result22.structuredContent).toEqual(accepted);
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("enforces assertion expiry after an awaited default lookup", async () => {
  await setup();
  f.change({ accessPermission: "read-control", controlEnabled: true });
  const { spawn, readDefaults } = stubStart();
  readDefaults.mockImplementation(() =>
    Promise.try(() => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 900001);
      return defaults();
    }),
  );
  unavailable(await call("bb_start_thread", start));
  expect(spawn).not.toHaveBeenCalled();
});

it("rejects forwarded Host/Origin and BB routes while allowing authenticated project discovery", async () => {
  await setup();
  const token = await f.token();
  const result23 = await f.rpc("tools/list", {}, token, {
    host: "bb.example.net",
    "x-forwarded-host": "mcp.example.org",
  });
  expect(result23.status).toBe(403);
  const result24 = await f.rpc("tools/list", {}, token, { origin: "https://other.example.net" });
  expect(result24.status).toBe(403);
  const result25 = await f.request("/api/v1/projects", {
    headers: { "cf-access-jwt-assertion": token },
  });
  expect(result25.status).toBe(404);
  const result26 = await call("bb_list_projects", {}, token);
  expect(result26.structuredContent).toEqual({
    nextCursor: null,
    projects: [
      { id: "proj_a", name: "Allowed" },
      { id: "proj_hidden", name: "Private" },
    ],
  });
  expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual(["projects.list"]);
});

it("bounds unavailable key retrieval by the fetch abort signal", async () => {
  await setup();
  const token = await f.token();
  const fetcher = vi.fn<typeof fetch>((_url, init) =>
    Promise.try(() => {
      const {
        promise: pendingPromise3,
        resolve: _resolve,
        reject,
      } = Promise.withResolvers<never>();
      try {
        init?.signal?.addEventListener("abort", () => reject(new Error("KEY_FETCH_ABORTED")), {
          once: true,
        });
      } catch (error) {
        reject(error);
      }
      return pendingPromise3;
    }),
  );
  await expect(
    authenticator(fetcher)({ "cf-access-jwt-assertion": token }, f.policy(), f.policy()),
  ).rejects.toThrow();
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("keeps uncertain Cloudflare submissions unknown and never replays them after reload", async () => {
  f = await fixture(
    {},
    { limits: { responseWaitMs: 20, sdkDeadlineMs: 80 } },
    undefined,
    "cloudflare-access",
  );
  f.change({ accessPermission: "read-control", controlEnabled: true });
  const { spawn } = stubStart();
  spawn.mockImplementation(() => Promise.withResolvers<never>().promise);
  const result27 = await call("bb_start_thread", start);
  const pending = result27.structuredContent;
  expect(pending.state).toBe("pending");
  await expect
    .poll(async () => {
      const result28 = await call("bb_get_operation", { operationId: pending.operationId });
      return result28.structuredContent.state;
    })
    .toBe("unknown");
  await f.restart();
  const result29 = await call("bb_start_thread", start);
  expect(result29.structuredContent.state).toBe("unknown");
  expect(
    f.host.harness.inspection.sdk.calls.filter((c) => c.path === "threads.spawn"),
  ).toHaveLength(0);
});
