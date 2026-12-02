import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { ProjectState, ProjectSummary, SettingsContract } from "./rpc";
import { message } from "./use-project-settings";

/** Saved summaries are independent of the dialog's prompt baseline and draft. */
export const useProjectOverview = function useProjectOverview(
  editorLock: RefObject<boolean>,
  editorPending: boolean,
) {
  const rpc = useRpc<SettingsContract>();
  const [rows, setRows] = useState<ProjectSummary[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<{ id: string; message: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const generation = useRef(0);
  const writeLock = useRef(false);
  const alive = useRef(false);
  const activeRead = useRef(false);
  const readAttempt = useRef(-1);
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);

  const refresh = useCallback(() => {
    generation.current += 1;
    setAttempt((n) => n + 1);
  }, []);
  useRealtime("settings.changed", (payload) => {
    if (
      payload &&
      typeof payload === "object" &&
      "kind" in payload &&
      (payload.kind === "default" || payload.kind === "project")
    ) {
      refresh();
    }
  });
  useEffect(() => {
    if (connection === "connected" && previousConnection.current !== "connected") {
      refresh();
    }
    previousConnection.current = connection;
  }, [connection, refresh]);
  useEffect(() => {
    alive.current = true;
    readAttempt.current = -1;
    return () => {
      alive.current = false;
      generation.current += 1;
    };
  }, []);
  useEffect(() => {
    if (pending || editorPending || readAttempt.current === attempt) {
      return;
    }
    readAttempt.current = attempt;
    const request = (generation.current += 1);
    let current = true;
    let settled = false;
    activeRead.current = true;
    setReading(true);
    const valid = () => current && alive.current && generation.current === request;
    const reading = rpc.call("listProjectSummaries", {}).then((result) => {
      if (!valid()) {
        return;
      }
      setRows(result);
      return setReadError(null);
    });
    const handled = (async () => {
      try {
        await reading;
      } catch (error) {
        if (valid()) {
          setReadError(message(error));
        }
      }
    })();
    void handled.finally(() => {
      settled = true;
      if (valid()) {
        activeRead.current = false;
        setReading(false);
      }
    });
    return () => {
      current = false;
      if (!settled && readAttempt.current === attempt) {
        readAttempt.current = -1;
      }
    };
  }, [rpc, attempt, pending, editorPending]);

  const persist = async function persist(row: ProjectSummary, enabledOverride: boolean | null) {
    if (writeLock.current || editorLock.current || readError || !rows) {
      return;
    }
    const refreshAfter = activeRead.current;
    generation.current += 1;
    writeLock.current = true;
    activeRead.current = false;
    setReading(false);
    setPending(row.id);
    setWriteError(null);
    setSaved(null);
    await (async () => rpc.call("setEnablement", { enabledOverride, projectId: row.id }))()
      .then((state) => {
        if (state.projectId !== row.id) {
          throw new Error("Project response did not match the save target.");
        }
        if (!alive.current) {
          return;
        }
        generation.current += 1;
        setRows(
          (old) =>
            old?.map((item) =>
              item.id === row.id
                ? {
                    ...item,
                    enabled: state.enabled,
                    enabledOverride: state.enabledOverride,
                    promptSource: state.prompt === null ? "default" : "custom",
                  }
                : item,
            ) ?? null,
        );
        return setSaved(`Saved settings for ${row.name}.`);
      })
      .catch((error: unknown) => {
        if (alive.current) {
          setWriteError({ id: row.id, message: message(error) });
        }
      })
      .finally(() => {
        writeLock.current = false;
        if (alive.current) {
          setPending(null);
          if (refreshAfter) {
            refresh();
          }
        }
      });
  };
  const confirmPrompt = function confirmPrompt(state: ProjectState) {
    generation.current += 1;
    setRows(
      (old) =>
        old?.map((row) =>
          row.id === state.projectId
            ? { ...row, promptSource: state.prompt === null ? "default" : "custom" }
            : row,
        ) ?? null,
    );
    refresh();
  };
  return {
    confirmPrompt,
    pending,
    persist,
    readError,
    reading,
    refresh,
    rows,
    saved,
    writeError,
    writeLock,
  };
};
