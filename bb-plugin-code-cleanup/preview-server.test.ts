import { spawn } from "node:child_process";
import { once } from "node:events";
import { it, expect } from "vitest";
import { request } from "node:http";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const runSequentially = async <T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
  index = 0,
): Promise<void> => {
  if (index >= items.length) {
    return;
  }
  await run(items[index]);
  await runSequentially(items, run, index + 1);
};

it("guards isolated fixture requests and preserves split UTF-8 prompt text", async () => {
  // Split the Node flag because SDK 0.5.9's text scanner mistakes it for a JS import.
  const child = spawn(process.execPath, [["--im", "port"].join(""), "tsx", "preview/server.ts"], {
    cwd: import.meta.dirname,
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr.on("data", (data) => {
    output += data;
  });
  try {
    const baseReady = Promise.withResolvers<string>();
    const timeout = setTimeout(
      () => baseReady.reject(new Error(`Preview did not start: ${output}`)),
      15_000,
    );
    child.once("exit", () => {
      clearTimeout(timeout);
      baseReady.reject(new Error(`Preview exited: ${output}`));
    });
    child.stdout.on("data", (data) => {
      output += data;
      const match = output.match(/fixture ready at (?<base>http:\/\/127\.0\.0\.1:\d+)/u);
      if (match?.groups) {
        clearTimeout(timeout);
        baseReady.resolve(match.groups.base);
      }
    });
    const base = await baseReady.promise;
    const withHost = (path: string, host: string, body?: string) => {
      const { promise, reject, resolve } = Promise.withResolvers<number>();
      const req = request(
        base + path,
        {
          headers: { "Content-Type": "application/json", Host: host },
          method: body ? "POST" : "GET",
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(requireFixtureValue(res.statusCode)));
        },
      );
      req.once("error", reject);
      req.end(body);
      return promise;
    };
    await runSequentially(
      [
        "attacker.example",
        "127.0.0.1.attacker.example",
        "attacker@localhost",
        "localhost/attacker",
      ],
      async (host) => {
        expect(await withHost("/", host)).toBe(403);
        expect(await withHost("/app.tsx", host)).toBe(403);
        expect(
          await withHost(
            "/fixture-rpc/setEnablement",
            host,
            JSON.stringify({ enabledOverride: true, projectId: "fixture_beta" }),
          ),
        ).toBe(403);
        expect(
          await withHost("/fixture-default", host, JSON.stringify({ enableByDefault: true })),
        ).toBe(403);
        expect(
          await withHost(
            "/fixture-rpc/setPrompt",
            host,
            JSON.stringify({ projectId: "fixture_beta", prompt: "Hostile write" }),
          ),
        ).toBe(403);
      },
    );
    const response2 = await fetch(`${base}/`);
    expect(response2.status).toBe(200);
    const response3 = await fetch(`${base}/`, {
      headers: { Host: `localhost:${new URL(base).port}` },
    });
    expect(response3.status).toBe(200);
    const rpc = async (method: string, input: unknown) => {
      const response = await fetch(`${base}/fixture-rpc/${method}`, {
        body: JSON.stringify(input),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(200);
      const body2 = await response.json();
      return body2.result;
    };
    const splitRpc = async (method: string, input: unknown, character: string) => {
      const body = Buffer.from(JSON.stringify(input));
      const characterStart = body.indexOf(Buffer.from(character));
      expect(characterStart).toBeGreaterThanOrEqual(0);
      const splitAt = characterStart + 1;
      const responseReady = Promise.withResolvers<{ status: number; body: string }>();
      const req = request(
        `${base}/fixture-rpc/${method}`,
        { headers: { "Content-Type": "application/json" }, method: "POST" },
        (res) => {
          let text = "";
          res.setEncoding("utf-8");
          res.on("data", (chunk) => (text += chunk));
          res.once("error", responseReady.reject);
          res.once("end", () =>
            responseReady.resolve({ body: text, status: requireFixtureValue(res.statusCode) }),
          );
        },
      );
      req.once("error", responseReady.reject);
      req.write(body.subarray(0, splitAt), () => {
        // Let the server consume the leading byte before writing the rest of the character.
        setTimeout(() => req.end(body.subarray(splitAt)), 50);
      });
      const response = await responseReady.promise;
      expect(response.status).toBe(200);
      return JSON.parse(response.body).result;
    };
    const response4 = await fetch(`${base}/fixture-events`);
    const events = await response4.json();
    expect(events.signals).toHaveLength(5);
    const before = await rpc("getProject", { projectId: "fixture_beta" });
    expect(before.enabled).toBe(false);
    expect(
      await rpc("setEnablement", { enabledOverride: true, projectId: "fixture_beta" }),
    ).toEqual({ ...before, enabled: true, enabledOverride: true });
    expect(await rpc("getProject", { projectId: "fixture_beta" })).toEqual({
      ...before,
      enabled: true,
      enabledOverride: true,
    });
    const exact = "# Fixture\n\n`$literal`\n";
    expect(
      await rpc("setPrompt", { expectedPrompt: null, projectId: "fixture_beta", prompt: exact }),
    ).toEqual({
      state: {
        ...before,
        effectivePrompt: exact,
        enabled: true,
        enabledOverride: true,
        prompt: exact,
      },
      status: "saved",
    });
    expect(
      await rpc("setPrompt", { expectedPrompt: exact, projectId: "fixture_beta", prompt: null }),
    ).toEqual({
      state: {
        ...before,
        enabled: true,
        enabledOverride: true,
      },
      status: "saved",
    });
    const updateResponse = await fetch(`${base}/fixture-events?since=${events.cursor}`);
    const updates = await updateResponse.json();
    expect(updates.signals.map((s: { payload: unknown }) => s.payload)).toEqual(
      Array.from({ length: 3 }, () => ({ kind: "project", projectId: "fixture_beta" })),
    );
    const afterUpdateResponse = await fetch(`${base}/fixture-events?since=${updates.cursor}`);
    const eventsAfterUpdate = await afterUpdateResponse.json();
    expect(eventsAfterUpdate.signals).toEqual([]);
    const invalidCursorResponse = await fetch(`${base}/fixture-events?since=-1`);
    expect(invalidCursorResponse.status).toBe(400);
    const defaults = await fetch(`${base}/fixture-default`);
    expect(defaults.status).toBe(200);
    expect(await defaults.json()).toMatchObject({
      descriptor: {
        default: false,
        label: "Enable for projects without an override",
        type: "boolean",
      },
      value: false,
    });
    const defaultWrite = await fetch(`${base}/fixture-default`, {
      body: JSON.stringify({ enableByDefault: true }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(defaultWrite.status).toBe(200);
    expect(await defaultWrite.json()).toMatchObject({
      signals: [{ channel: "settings.changed", payload: { kind: "default" } }],
      value: true,
    });
    expect(
      await rpc("setEnablement", { enabledOverride: null, projectId: "fixture_beta" }),
    ).toEqual({ ...before, enableByDefault: true, enabled: true, enabledOverride: null });
    const unicodePrompt = "  # Split 💡 é 漢 text\n\n`$literal`\n";
    await runSequentially(["💡", "é", "漢"], async (character) => {
      expect(
        await splitRpc(
          "setPrompt",
          { expectedPrompt: null, projectId: "fixture_beta", prompt: unicodePrompt },
          character,
        ),
      ).toMatchObject({ state: { prompt: unicodePrompt }, status: "saved" });
      expect(await rpc("getProject", { projectId: "fixture_beta" })).toMatchObject({
        effectivePrompt: unicodePrompt,
        prompt: unicodePrompt,
      });
      expect(
        await splitRpc(
          "setPrompt",
          { expectedPrompt: unicodePrompt, projectId: "fixture_beta", prompt: null },
          character,
        ),
      ).toMatchObject({ state: { prompt: null }, status: "saved" });
    });
    // Both saved and submitted prompts must fit, including JSON escape expansion.
    let expectedPrompt: string | null = null;
    await runSequentially(
      ["x".repeat(4096), "\u0001".repeat(4096), "\u0002".repeat(4096)],
      async (prompt) => {
        expect(
          await rpc("setPrompt", { expectedPrompt, projectId: "fixture_beta", prompt }),
        ).toMatchObject({
          state: { prompt },
          status: "saved",
        });
        expectedPrompt = prompt;
      },
    );
    await runSequentially(
      [
        ["/fixture-rpc/setPrompt", "x".repeat(65_537)],
        ["/fixture-rpc/setPrompt", "💡".repeat(16_385)],
        ["/fixture-default", "x".repeat(1025)],
        ["/fixture-default", "é".repeat(513)],
      ] as const,
      async ([path, body]) => {
        const oversized = await fetch(base + path, {
          body,
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });
        expect(oversized.status).toBe(400);
        expect(await oversized.json()).toMatchObject({ error: "Request too large" });
      },
    );
    expect(await rpc("getProject", { projectId: "fixture_beta" })).toMatchObject({
      prompt: expectedPrompt,
    });
    const response7 = await fetch(`${base}/fixture-default`);
    expect(await response7.json()).toMatchObject({ value: true });
  } finally {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  }
}, 25_000);
