import type { ReactNode } from "react";

type Handler = (input: never) => unknown;

const THEME = { mode: "dark" as const, name: "pierre-dark" };

const rpc = {
  call: (method: string, input: unknown) =>
    Promise.try(() => {
      const handler = (globalThis as unknown as { __rpc: Record<string, Handler> }).__rpc[method];
      if (handler === undefined) {
        throw new Error(`Unexpected RPC ${method}`);
      }
      return handler(input as never);
    }),
};

export const useRpc = () => rpc;
export const useBbNavigate = () => ({ experimental_openFilePreview: () => true });
export const experimental_useCodeTheme = () => THEME;
export const experimental_Icon = ({ className }: { name: string; className?: string }) => (
  <span className={className} />
);
export const definePluginApp = (setup: unknown) => setup;
export interface ExperimentalIconProps {
  name: string;
  className?: string;
  children?: ReactNode;
}
