import { useEffect, useState } from "react";
import type { PageTheme } from "./page/annotator";

const TOKENS: Record<keyof PageTheme, readonly string[]> = {
  accent: ["--primary"],
  accentText: ["--primary-foreground"],
  border: ["--border"],
  danger: ["--destructive"],
  font: ["--font-sans"],
  input: ["--background"],
  mutedText: ["--muted-foreground"],
  ring: ["--ring", "--primary"],
  surface: ["--popover", "--background"],
  text: ["--popover-foreground", "--foreground"],
};

export const readHostTheme = function readHostTheme(
  root: HTMLElement = document.documentElement,
): PageTheme {
  const style = getComputedStyle(root);
  const theme = {} as PageTheme;
  for (const [key, names] of Object.entries(TOKENS) as [keyof PageTheme, readonly string[]][]) {
    theme[key] = names.map((name) => style.getPropertyValue(name).trim()).find(Boolean) ?? "";
  }
  return theme;
};

export const useHostTheme = function useHostTheme(): PageTheme {
  const [theme, setTheme] = useState(readHostTheme);
  useEffect(() => {
    const update = () =>
      setTheme((current) => {
        const next = readHostTheme();
        return JSON.stringify(next) === JSON.stringify(current) ? current : next;
      });
    const observer = new MutationObserver(update);
    for (const node of [document.documentElement, document.body].filter(Boolean)) {
      observer.observe(node, {
        attributeFilter: ["class", "style", "data-theme"],
        attributes: true,
      });
    }
    observer.observe(document.head, { characterData: true, childList: true, subtree: true });
    const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
    scheme?.addEventListener("change", update);
    return () => {
      observer.disconnect();
      scheme?.removeEventListener("change", update);
    };
  }, []);
  return theme;
};
