import { clsx } from "clsx";
import type { ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
};

export const formatHomePathForDisplay = function formatHomePathForDisplay(
  pathValue: string,
): string {
  const homePrefix =
    pathValue.match(/^\/Users\/[^/]+(?=\/|$)/u)?.[0] ??
    pathValue.match(/^\/home\/[^/]+(?=\/|$)/u)?.[0] ??
    pathValue.match(/^\/root(?=\/|$)/u)?.[0] ??
    pathValue.match(/^[A-Za-z]:[\\/][Uu][Ss][Ee][Rr][Ss][\\/][^\\/]+(?=[\\/]|$)/u)?.[0];
  return homePrefix === undefined ? pathValue : `~${pathValue.slice(homePrefix.length)}`;
};
