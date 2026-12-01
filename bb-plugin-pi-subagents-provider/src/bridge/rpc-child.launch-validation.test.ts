import { afterEach, expect, it, vi } from "vitest";
import { PiRpcChild, PI_BRIDGE_ARGS_ENV, PI_BRIDGE_COMMAND_ENV } from "./rpc-child.js";

const channels = vi.hoisted(() => ({ opened: vi.fn() }));
vi.mock("./bridge-channel.js", () => ({
  PiBridgeChannel: function PiBridgeChannel() {
    channels.opened();
    return { close: () => undefined };
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each(["not-json", "[1]", "{}"])(
  "rejects invalid launch arguments %s before allocating a channel",
  (args) => {
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, args);
    expect(
      () =>
        new PiRpcChild({
          args: [],
          cwd: process.cwd(),
          env: process.env,
          onChannelMessage: () => undefined,
          onEvent: () => undefined,
          onExit: () => undefined,
          recordThreadId: null,
        }),
    ).toThrow();
    expect(channels.opened).not.toHaveBeenCalled();
  },
);
