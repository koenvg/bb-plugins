import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";

export type RpcLoadStatus = "loading" | "ready" | "error";

/** `read` and `subscribe` must keep their identity, or every render loads again. */
export const useLiveRpc = function useLiveRpc<T>(
  channel: string,
  read: () => Promise<T>,
  subscribe?: (reload: () => void) => () => void,
): [T | null, () => void, RpcLoadStatus] {
  const connection = useRealtimeConnectionState();
  const [value, setValue] = useState<T | null>(null);
  const [connectionVersion, setConnectionVersion] = useState({ connection, generation: 0 });
  const [loadStatus, setLoadStatus] = useState<{ status: RpcLoadStatus; generation: number }>({
    generation: 0,
    status: "loading",
  });
  // Adjust before commit: a connected render must not publish pre-reconnect readiness.
  if (connection !== connectionVersion.connection) {
    setConnectionVersion({
      connection,
      generation:
        connectionVersion.generation +
        (connection === "connected" && connectionVersion.connection === "reconnecting" ? 1 : 0),
    });
  }
  const { generation } = connectionVersion;
  const reload = useRef<() => void>(() => {
    // Replaced once the effect subscribes.
  });
  useRealtime(channel, () => reload.current());
  useEffect(() => {
    let current = true;
    let latestLoad = 0;
    const load = () => {
      latestLoad += 1;
      const thisLoad = latestLoad;
      setLoadStatus({ generation, status: "loading" });
      const run = async () => {
        try {
          const result = await read();
          if (current && thisLoad === latestLoad) {
            setValue(result);
            setLoadStatus({ generation, status: "ready" });
          }
        } catch {
          if (current && thisLoad === latestLoad) {
            setLoadStatus({ generation, status: "error" });
          }
        }
      };
      void run();
    };
    reload.current = load;
    load();
    const unsubscribe = subscribe?.(load);
    return () => {
      current = false;
      reload.current = () => {
        // Unmounted; ignore late reload triggers.
      };
      unsubscribe?.();
    };
  }, [read, subscribe, generation]);
  return [
    value,
    useCallback(() => reload.current(), []),
    connection === "connected" && loadStatus.generation === generation
      ? loadStatus.status
      : "loading",
  ];
};
