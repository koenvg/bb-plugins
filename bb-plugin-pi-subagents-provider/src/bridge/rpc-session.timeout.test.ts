import { BRIDGE_JSON_RPC_ERRORS } from "@get-bb/plugin-sdk/provider-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PI_BRIDGE_ARGS_ENV,
  PI_BRIDGE_COMMAND_ENV,
  PiRpcChild,
  PiRpcTimeoutError,
} from "./rpc-child.js";
import { PiSessionChannel } from "./session-channel.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const captureRejection = async function captureRejection(
  promise: Promise<unknown>,
): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
};

describe("Pi RPC timeout error codes", () => {
  it("rejects timed-out PiRpcChild requests with PROVIDER_TIMEOUT", async () => {
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify(["-e", "setInterval(() => {}, 1000)"]));
    vi.useFakeTimers();
    const child = new PiRpcChild({
      args: [],
      cwd: process.cwd(),
      env: { ...process.env },
      onChannelMessage: () => null,
      onEvent: () => null,
      onExit: () => null,
      recordThreadId: null,
    });
    try {
      const pending = captureRejection(child.request({ type: "get_state" }, 50));
      await vi.advanceTimersByTimeAsync(50);
      const rejection = await pending;
      expect(rejection).toBeInstanceOf(PiRpcTimeoutError);
      expect(rejection).toMatchObject({
        code: BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT,
        message: "pi did not answer get_state in time",
        name: "PiRpcTimeoutError",
      });
    } finally {
      child.kill();
      await child.waitForExit();
    }
  });

  it("rejects PiSessionChannel readiness and channel timeouts with PROVIDER_TIMEOUT", async () => {
    vi.useFakeTimers();
    const channel = new PiSessionChannel(() => null);
    try {
      const readyPending = captureRejection(channel.awaitReady(50));
      await vi.advanceTimersByTimeAsync(50);
      const readyRejection = await readyPending;
      expect(readyRejection).toBeInstanceOf(PiRpcTimeoutError);
      expect(readyRejection).toMatchObject({
        code: BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT,
        message: "pi extension did not report ready in time",
        name: "PiRpcTimeoutError",
      });

      const channelPending = captureRejection(channel.request({ method: "leaf" }, 50));
      await vi.advanceTimersByTimeAsync(50);
      const channelRejection = await channelPending;
      expect(channelRejection).toBeInstanceOf(PiRpcTimeoutError);
      expect(channelRejection).toMatchObject({
        code: BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT,
        message: "pi extension did not answer leaf",
        name: "PiRpcTimeoutError",
      });
    } finally {
      channel.dispose(new Error("test teardown"));
    }
  });
});
