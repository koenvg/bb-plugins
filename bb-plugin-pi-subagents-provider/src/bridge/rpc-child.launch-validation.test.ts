import { afterEach, expect, it, vi } from "vitest";
import { PiRpcChild, PI_BRIDGE_ARGS_ENV, PI_BRIDGE_COMMAND_ENV } from "./rpc-child.js";

const channels = vi.hoisted(() => {
  const opened = vi.fn();
  const PiBridgeChannel = function PiBridgeChannel() {
    opened();
    return { close: () => null };
  };
  return { PiBridgeChannel, opened };
});
vi.mock("./bridge-channel.js", () => ({
  PiBridgeChannel: channels.PiBridgeChannel,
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
          onChannelMessage: () => {},
          onEvent: () => {},
          onExit: () => {},
          recordThreadId: null,
        }),
    ).toThrow();
    expect(channels.opened).not.toHaveBeenCalled();
  },
);
