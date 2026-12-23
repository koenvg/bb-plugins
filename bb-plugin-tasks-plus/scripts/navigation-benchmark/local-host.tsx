// Harness-only implementation of the documented PluginSdkApp runtime boundary.
// It supplies host integration, never Tasks selection, saves, cache or editor logic.
import * as React from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import type {
  BbContext,
  BbNavigate,
  ExperimentalPanelController,
  ExperimentalOpenTabOptions,
  ExperimentalTabRegistration,
  PluginNavPanelRegistration,
  PluginRealtimeConnectionState,
  PluginSdkApp,
} from "@get-bb/plugin-sdk/app";
import type { PluginRpcClient, PluginRpcContract } from "@get-bb/plugin-sdk";
import { Icon } from "../../components/ui/icon.js";

const Scope = React.createContext<symbol | null>(null);
type RuntimeGlobal = typeof globalThis & {
  __bbPluginRuntime?: { react: typeof React; pluginSdkApp: Partial<PluginSdkApp> };
};
export interface LocalHostOptions {
  panel: PluginNavPanelRegistration;
  tabs: readonly ExperimentalTabRegistration[];
  rpc: (method: string, input: unknown) => Promise<unknown>;
  context?: BbContext;
}
const roundTripWireValue = <T,>(value: T): T => {
  const body = JSON.stringify(value);
  return JSON.parse(body) as T;
};

export const createLocalHost = function createLocalHost(options: LocalHostOptions) {
  const global = globalThis as RuntimeGlobal;
  const previous = global.__bbPluginRuntime;
  let disposed = false;
  let root: Root | null = null;
  const identity = Symbol("local-host");
  const channels = new Map<string, Set<(payload: unknown) => void>>();
  const rpcCalls: { method: string; input: unknown }[] = [];
  const navigateCalls: {
    method: "toPluginPanel";
    path: string;
    options: { subPath: string; replace: boolean };
  }[] = [];
  const panelCalls: (
    | { method: "openTab" | "toggleTab"; options: ExperimentalOpenTabOptions }
    | { method: "close" }
  )[] = [];
  const context = Object.freeze({
    experimental_pluginPanel: null,
    projectId: null,
    threadId: null,
    ...options.context,
  });
  const settings = Object.freeze({ isLoading: false, values: undefined });
  const live = () => {
    if (disposed) {
      throw new Error("Owned host disposed");
    }
  };
  const store = function store<T>(initial: T) {
    let snapshot = initial;
    const listeners = new Set<() => void>();
    return {
      clear() {
        listeners.clear();
      },
      get: () => snapshot,
      set(next: T) {
        live();
        if (Object.is(snapshot, next)) {
          return;
        }
        snapshot = next;
        // Changes during delivery affect the next event.
        const recipients = [...listeners];
        for (const listener of recipients) {
          listener();
        }
      },
      subscribe(listener: () => void) {
        live();
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  };
  const route = store("all");
  const ticket = store(true);
  const routePublications: string[] = [];
  const acceptedRoutes: string[] = [];
  let routeTask: ReturnType<typeof setTimeout> | undefined;
  // One native task per accepted route; the real commit guard includes microtasks.
  const scheduleRoute = () => {
    if (routeTask !== undefined || !acceptedRoutes.length) {
      return;
    }
    routeTask = setTimeout(() => {
      routeTask = undefined;
      if (disposed) {
        return;
      }
      const next = acceptedRoutes.shift();
      if (next === undefined) {
        return;
      }
      routePublications.push(next);
      route.set(next);
      scheduleRoute();
    }, 0);
  };
  const acceptRoute = (subPath: string) => {
    live();
    acceptedRoutes.push(subPath);
    scheduleRoute();
  };
  const connection = store<PluginRealtimeConnectionState>("connected");
  const rpcClient = {
    async call(method: string, input?: unknown) {
      live();
      const normalized = input === undefined ? null : roundTripWireValue(input);
      rpcCalls.push({ input: normalized, method });
      const result = await options.rpc(method, normalized);
      // Revoke publication rights from responses after disposal.
      live();
      return roundTripWireValue(result);
    },
  } as PluginRpcClient;
  const blockedNavigation = new Map<PropertyKey, () => never>();
  const navigate = new Proxy(
    {
      toPluginPanel(path: string, navigation?: { subPath?: string; replace?: boolean }) {
        live();
        if (path !== options.panel.path || typeof (navigation?.subPath ?? "") !== "string") {
          throw new Error("Owned host blocks non-Tasks navigation");
        }
        const subPath = navigation?.subPath ?? "";
        navigateCalls.push({
          method: "toPluginPanel",
          options: { replace: navigation?.replace ?? false, subPath },
          path,
        });
        acceptRoute(subPath);
      },
    },
    {
      get(target, name) {
        if (name in target) {
          return Reflect.get(target, name);
        }
        if (!blockedNavigation.has(name)) {
          blockedNavigation.set(name, () => {
            throw new Error(`Owned host blocks navigation ${String(name)}`);
          });
        }
        return blockedNavigation.get(name);
      },
    },
  ) as BbNavigate;
  const supportsTab = function supportsTab(input: ExperimentalOpenTabOptions) {
    const requested = input.tab;
    return (
      input.target === undefined &&
      requested.availability === "fixed" &&
      requested.context.kind === "nav-panel" &&
      requested.context.panelId === options.panel.id &&
      options.tabs.some(
        (tab) =>
          tab.id === requested.id &&
          tab.availability === "fixed" &&
          tab.context.kind === "nav-panel" &&
          tab.context.panelId === options.panel.id,
      )
    );
  };
  const panel: ExperimentalPanelController = {
    close() {
      live();
      panelCalls.push({ method: "close" });
      ticket.set(false);
      return true;
    },
    closeTab: () => false,
    getTabs: () => ({ open: false, selectedKey: null, tabs: [] }),
    openTab(input) {
      live();
      panelCalls.push({ method: "openTab", options: input });
      if (!supportsTab(input)) {
        return false;
      }
      ticket.set(true);
      return true;
    },
    selectTab: () => false,
    toggleTab(input) {
      live();
      panelCalls.push({ method: "toggleTab", options: input });
      if (!supportsTab(input)) {
        return false;
      }
      ticket.set(!ticket.get());
      return true;
    },
  };
  const useOwner = function useOwner() {
    const owner = React.useContext(Scope);
    live();
    if (owner !== identity) {
      throw new Error("SDK hook outside owned host context");
    }
  };
  const absentCreatorSdk = new Proxy({} as ReturnType<PluginSdkApp["useSdk"]>, {
    get(_target, name) {
      throw new Error(`Owned host blocks SDK access ${String(name)}`);
    },
  });
  const OwnedIcon = (props: React.ComponentProps<PluginSdkApp["experimental_Icon"]>) => {
    useOwner();
    if (props.name !== "Bot") {
      throw new Error("Owned host blocks unsupported SDK glyph");
    }
    return <Icon {...props} name="Bot" />;
  };
  const useAppPanel = function useAppPanel() {
    useOwner();
    return panel;
  };
  const usePluginId = function usePluginId() {
    useOwner();
    return "tasks-plus";
  };
  const supported = {
    experimental_Icon: OwnedIcon,
    experimental_useAppPanel: useAppPanel,
    experimental_usePluginId: usePluginId,
    useBbContext() {
      useOwner();
      return context;
    },
    useBbNavigate() {
      useOwner();
      return navigate;
    },
    useRealtime(channel: string, handler: (payload: unknown) => void) {
      useOwner();
      const current = React.useRef(handler);
      React.useEffect(() => {
        current.current = handler;
      });
      React.useEffect(() => {
        const listener = (payload: unknown) => current.current(payload);
        const listeners = channels.get(channel) ?? new Set();
        channels.set(channel, listeners);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (!listeners.size) {
            channels.delete(channel);
          }
        };
      }, [channel]);
    },
    useRealtimeConnectionState() {
      useOwner();
      return React.useSyncExternalStore(connection.subscribe, connection.get, connection.get);
    },
    useRpc<Contract extends PluginRpcContract>() {
      useOwner();
      return rpcClient as PluginRpcClient<Contract>;
    },
    useSdk() {
      useOwner();
      return absentCreatorSdk;
    },
    useSettings() {
      useOwner();
      return settings;
    },
  } satisfies Partial<PluginSdkApp>;
  const runtime = new Proxy(supported, {
    get(target, name) {
      if (name in target) {
        return Reflect.get(target, name);
      }
      throw new Error(`Owned host blocks unsupported SDK operation ${String(name)}`);
    },
  });
  const installed = { pluginSdkApp: runtime, react: React };
  global.__bbPluginRuntime = installed;
  const dispose = function dispose() {
    if (disposed) {
      return;
    }
    if (routeTask !== undefined) {
      clearTimeout(routeTask);
    }
    routeTask = undefined;
    acceptedRoutes.length = 0;
    root?.unmount();
    root = null;
    disposed = true;
    channels.clear();
    route.clear();
    ticket.clear();
    connection.clear();
    if (global.__bbPluginRuntime === installed) {
      global.__bbPluginRuntime = previous;
    }
  };
  return {
    behavior: {
      emitRealtime(channel: string, payload: unknown) {
        return Promise.try(() => {
          live();
          const normalized = payload === undefined ? null : roundTripWireValue(payload);
          const recipients = [...(channels.get(channel) ?? [])];
          for (const listener of recipients) {
            listener(normalized);
          }
        });
      },
      setRealtimeConnectionState: connection.set,
      setTicketVisible: ticket.set,
    },
    dispose,
    inspection: {
      experimental_panelCalls: panelCalls,
      navigateCalls,
      routePublications,
      rpcCalls,
    },
    lifecycle: {
      mount(
        container: HTMLElement,
        Component: React.ComponentType<{ subPath: string; ticketVisible: boolean }>,
        subPath = "all",
      ) {
        live();
        if (root) {
          throw new Error("Owned host already mounted");
        }
        route.set(subPath);
        const Frame = () => {
          const routePath = React.useSyncExternalStore(route.subscribe, route.get, route.get);
          const ticketVisible = React.useSyncExternalStore(
            ticket.subscribe,
            ticket.get,
            ticket.get,
          );
          return (
            <Scope.Provider value={identity}>
              <Component subPath={routePath} ticketVisible={ticketVisible} />
            </Scope.Provider>
          );
        };
        root = createRoot(container);
        root.render(<Frame />);
      },
      rerender: acceptRoute,
      unmount: dispose,
    },
  };
};
