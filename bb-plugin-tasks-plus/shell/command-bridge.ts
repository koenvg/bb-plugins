import { useEffect } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { BbNavigate } from "@get-bb/plugin-sdk/app";

export type PanelIntent = "new-task" | "help" | "switch-project";

type IntentListener = (intent: PanelIntent) => void;

const navigators: BbNavigate[] = [];
let intentListener: IntentListener | null = null;
let pendingIntent: PanelIntent | null = null;

const currentNavigator = function currentNavigator(): BbNavigate | undefined {
  return navigators[navigators.length - 1];
};

export const canRunTasksCommand = function canRunTasksCommand(): boolean {
  return currentNavigator() !== undefined;
};

export const openTasksPanel = function openTasksPanel(subPath: string): void {
  currentNavigator()?.toPluginPanel("tasks", { subPath });
};

export const sendPanelIntent = function sendPanelIntent(intent: PanelIntent): void {
  if (intentListener !== null) {
    intentListener(intent);
    return;
  }
  const navigate = currentNavigator();
  if (navigate === undefined) {
    return;
  }
  pendingIntent = intent;
  navigate.toPluginPanel("tasks");
};

export const useCommandNavigator = function useCommandNavigator(): void {
  const navigate = useBbNavigate();
  useEffect(() => {
    navigators.push(navigate);
    return () => {
      navigators.splice(navigators.lastIndexOf(navigate), 1);
    };
  }, [navigate]);
};

export const usePanelIntents = function usePanelIntents(listener: IntentListener): void {
  useEffect(() => {
    intentListener = listener;
    if (pendingIntent !== null) {
      const intent = pendingIntent;
      pendingIntent = null;
      listener(intent);
    }
    return () => {
      if (intentListener === listener) {
        intentListener = null;
      }
    };
  }, [listener]);
};
