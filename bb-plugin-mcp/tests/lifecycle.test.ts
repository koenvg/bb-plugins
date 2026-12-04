import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createServer } from "node:http";
import plugin from "../server.js";
import { readConfig, settingsDefinition } from "../config.js";
import { freePort, loopbackFetch } from "./fixtures.js";

let host: ReturnType<typeof createFakePluginHost>;
afterEach(async () => {
  await host?.harness.lifecycle.dispose();
});
const status = async function status() {
  const result = await host.harness.behavior.runCli(["status", "--json"]);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout ?? "{}");
};
const stored = async function stored() {
  return {
    controlEnabled: false,
    issuer: "https://login.example.net/realm",
    owner: "owner",
    port: await freePort(),
    publicOrigin: "https://unrelated.example.net",
    remoteEnabled: true,
  };
};
const start = async function start() {
  host.harness.behavior.runService("listener");
  await expect
    .poll(async () => {
      const result2 = await status();
      return result2.listener;
    })
    .toBe("listening");
};
const metadata = function metadata(port: number, origin = "unrelated.example.net") {
  return Promise.try(() =>
    loopbackFetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`, {
      headers: { host: origin },
    }),
  );
};

describe("BB settings and listener lifecycle", () => {
  it("starts disabled and reports prerequisites without claiming reachability", async () => {
    host = createFakePluginHost();
    await plugin(host.bb);
    host.harness.behavior.runService("listener");
    expect(await host.harness.behavior.runCli(["status", "--json"])).toMatchObject({
      exitCode: 0,
      stdout:
        '{"url":null,"port":null,"listener":"stopped","publicReachability":"unverified",' +
        '"configuration":"invalid","remoteEnabled":false,"authMode":null,"controlTools":"disabled",' +
        '"reloadRequired":true,"prerequisites":' +
        '"Existing tunnel, compatible OAuth issuer, and ChatGPT connection require operator setup."}',
    });
    expect(await status()).toMatchObject({
      configuration: "invalid",
      controlTools: "disabled",
      listener: "stopped",
      publicReachability: "unverified",
      remoteEnabled: false,
    });
    expect(host.harness.inspection.sdk.calls).toEqual([]);
    const descriptors = host.harness.inspection.registrations.settingsDescriptors;
    expect(descriptors.remoteEnabled.default).toBe(false);
    expect(descriptors.controlEnabled.default).toBe(false);
  });

  it.each([
    "https://login.example.net/",
    "https://login.example.net",
    "https://login.example.net/realm/",
    "https://login.example.net/realm",
  ])("preserves the exact bearer issuer in saved settings and metadata: %s", async (issuer) => {
    const values = { ...(await stored()), issuer };
    expect(readConfig(values)?.issuer).toBe(issuer);
    host = createFakePluginHost({ settings: values });
    await plugin(host.bb);
    await start();
    expect(await status()).toMatchObject({ configuration: "valid" });
    const reply = await metadata(values.port);
    const metadataText = await reply.text();
    expect(metadataText).toBe(
      `{"resource":"https://unrelated.example.net/mcp","authorization_servers":["${issuer}"],` +
        '"scopes_supported":["bb.read","bb.control"],"bearer_methods_supported":["header"]}',
    );
    expect(JSON.parse(metadataText).authorization_servers).toEqual([issuer]);
    host = await host.harness.lifecycle.reload(plugin);
    await start();
    const result12 = await metadata(values.port);
    const result4 = await result12.json();
    expect(result4.authorization_servers).toEqual([issuer]);
    expect(host.harness.inspection.sdk.calls).toEqual([]);
  });

  it.each([
    { publicOrigin: "http://public.example.net" },
    { publicOrigin: "https://public.example.net/path" },
    { publicOrigin: "https://user:password@public.example.net" },
    { publicOrigin: "https://public.example.net?token=x" },
    { port: 0 },
    { port: 38_886 },
    { port: 1.5 },
    { port: 65_536 },
    { owner: "" },
    { issuer: "http://login.example.net" },
    { issuer: "not-a-url" },
    { issuer: "https://user:password@login.example.net/" },
    { issuer: "https://login.example.net/?token=x" },
    { issuer: "https://login.example.net/#fragment" },
    { issuer: "https://localhost/" },
    { issuer: "https://login/" },
    { issuer: " https://login.example.net/" },
    { issuer: "https://LOGIN.example.net/" },
    { issuer: "https://login.example.net:443/" },
    { issuer: "https://login.example.net/realm/../" },
    { owner: " owner" },
  ])("invalid saved configuration prevents listener startup: %j", async (invalid) => {
    const values = { ...(await stored()), ...invalid };
    expect(readConfig(values)).toBeNull();
    host = createFakePluginHost({ settings: values });
    await plugin(host.bb);
    host.harness.behavior.runService("listener");
    expect(await status()).toMatchObject({
      configuration: "invalid",
      listener: "stopped",
      remoteEnabled: false,
    });
  });

  it("persists settings across reload and applies origin/port changes only after reload", async () => {
    const values = await stored();
    host = createFakePluginHost({ settings: values });
    await plugin(host.bb);
    await start();
    const result5 = await metadata(values.port);
    expect(result5.status).toBe(200);
    const nextPort = await freePort();
    await host.harness.behavior.setSettings({
      controlEnabled: true,
      port: nextPort,
      publicOrigin: "https://another.example.com",
    });
    expect(await status()).toMatchObject({
      controlTools: "enabled",
      listener: "listening",
      port: values.port,
      reloadRequired: true,
      url: `${values.publicOrigin}/mcp`,
    });
    const result6 = await metadata(values.port);
    expect(result6.status).toBe(200);
    await expect(metadata(nextPort, "another.example.com")).rejects.toThrow();
    let restored: unknown;
    host = await host.harness.lifecycle.reload(async (bb) => {
      restored = await bb.settings.define(settingsDefinition).get();
    });
    expect(restored).toEqual({
      ...values,
      accessAudience: "",
      accessOAuthIssuer: "",
      accessPermission: "read",
      authMode: "bearer-jwt",
      controlEnabled: true,
      port: nextPort,
      publicOrigin: "https://another.example.com",
    });
    host = await host.harness.lifecycle.reload(plugin);
    await start();
    expect(await status()).toMatchObject({
      port: nextPort,
      reloadRequired: false,
      url: "https://another.example.com/mcp",
    });
    await expect(metadata(values.port)).rejects.toThrow();
    const result7 = await metadata(nextPort, "another.example.com");
    expect(result7.status).toBe(200);
    expect(host.harness.inspection.sdk.calls).toEqual([]);
  });

  it("disable releases the port, re-enable requires reload, and invalid live values fail closed", async () => {
    const values = await stored();
    host = createFakePluginHost({ settings: values });
    await plugin(host.bb);
    await start();
    await host.harness.behavior.setSettings({ remoteEnabled: false });
    await expect
      .poll(async () => {
        const result8 = await status();
        return result8.listener;
      })
      .toBe("stopped");
    await expect(metadata(values.port)).rejects.toThrow();
    await host.harness.behavior.setSettings({ remoteEnabled: true });
    expect(await status()).toMatchObject({ listener: "stopped", reloadRequired: true });
    host = await host.harness.lifecycle.reload(plugin);
    await start();
    await host.harness.behavior.setSettings({ owner: "" });
    await expect
      .poll(async () => {
        const result9 = await status();
        return result9.listener;
      })
      .toBe("stopped");
    await expect(metadata(values.port)).rejects.toThrow();
  });

  it("repeated reload/dispose keeps no old listener or BB mutation", async () => {
    const values = await stored();
    host = createFakePluginHost({ settings: values });
    await plugin(host.bb);
    await Array.fromAsync(Array.from({ length: 5 }), async () => {
      await start();
      const result10 = await metadata(values.port);
      expect(result10.status).toBe(200);
      const previous = host;
      host = await previous.harness.lifecycle.reload(plugin);
      await expect(metadata(values.port)).rejects.toThrow();
      expect(previous.harness.inspection.sdk.calls).toEqual([]);
    });
    await start();
    await host.harness.lifecycle.dispose();
    await expect(metadata(values.port)).rejects.toThrow();
    const reuse = createServer();
    await (() => {
      const { promise: pendingPromise, resolve, reject } = Promise.withResolvers<undefined>();
      try {
        reuse.on("error", reject);
        reuse.listen(values.port, "127.0.0.1", () => {
          resolve(undefined);
        });
      } catch (error) {
        reject(error);
      }
      return pendingPromise;
    })();
    await (() => {
      const {
        promise: pendingPromise2,
        resolve,
        reject: fail,
      } = Promise.withResolvers<undefined>();
      try {
        reuse.close(() => {
          resolve(undefined);
        });
      } catch (error) {
        fail(error);
      }
      return pendingPromise2;
    })();
  });

  it("shutdown during startup releases the port", async () => {
    const values = await stored();
    host = createFakePluginHost({ settings: values });
    await plugin(host.bb);
    const service = host.harness.behavior.runService("listener");
    service.controller.abort();
    await service.done;
    await expect(metadata(values.port)).rejects.toThrow();
    const reuse = createServer();
    await (() => {
      const { promise: pendingPromise3, resolve, reject } = Promise.withResolvers<undefined>();
      try {
        reuse.on("error", reject);
        reuse.listen(values.port, "127.0.0.1", () => {
          resolve(undefined);
        });
      } catch (error) {
        reject(error);
      }
      return pendingPromise3;
    })();
    await (() => {
      const {
        promise: pendingPromise4,
        resolve,
        reject: fail2,
      } = Promise.withResolvers<undefined>();
      try {
        reuse.close(() => {
          resolve(undefined);
        });
      } catch (error) {
        fail2(error);
      }
      return pendingPromise4;
    })();
  });
});
