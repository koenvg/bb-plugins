import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useOutputSnapshot } from "./use-output-snapshot";
import type { OutputSnapshotOwner } from "./use-output-snapshot";

interface Target {
  button: HTMLButtonElement;
  container: HTMLSpanElement;
}
const itemSelector = '[data-footer-item="plugin:live-output/rate"]';
const triggerSelector = `${itemSelector} button[data-sidebar="menu-button"]`;

const RateBadges = function RateBadges({
  targets,
  getOwner,
}: {
  targets: Target[];
  getOwner: OutputSnapshotOwner;
}) {
  const { snapshot, disconnected } = useOutputSnapshot(getOwner);
  const ready = snapshot && !disconnected && snapshot.coverage !== "starting";
  const rate = ready
    ? (snapshot.smoothBytesPerSecond / 4).toLocaleString(undefined, { maximumFractionDigits: 1 })
    : "—";
  const description = ready
    ? `${rate} estimated tokens per second, thirty-second average${snapshot.coverage === "degraded" ? ", incomplete coverage" : ""}`
    : "Live output rate unavailable";
  return targets.map(({ container }) =>
    createPortal(
      <span title={description}>
        <span aria-hidden="true" className="whitespace-nowrap text-[10px] tabular-nums">
          {rate} tok/s
        </span>
        <span className="sr-only">{description}</span>
      </span>,
      container,
      container.id,
    ),
  );
};

// The public footer registration supplies only an icon/action, not a live label.
// Keep the BB 0.46 DOM attachment here, as Codex Quota does, without replacing host children.
export const createOutputFooter = function createOutputFooter(getOwner: OutputSnapshotOwner) {
  let open: (() => void) | null = null;
  let pending = false;
  const Overlay = () => {
    const navigate = useBbNavigate();
    const id = useId();
    const [targets, setTargets] = useState<Target[]>([]);
    useEffect(() => {
      const action = () => navigate.toPluginPanel("live-output");
      open = action;
      if (pending) {
        pending = false;
        action();
      }
      return () => {
        if (open === action) {
          open = null;
          pending = false;
        }
      };
    }, [navigate]);
    useEffect(() => {
      const attached = new Map<HTMLButtonElement, Target>();
      let serial = 0;
      const release = ({ button, container }: Target) => {
        container.remove();
        const descriptions = (button.getAttribute("aria-describedby") ?? "")
          .split(/\s+/u)
          .filter((token) => token && token !== container.id);
        if (descriptions.length) {
          button.setAttribute("aria-describedby", descriptions.join(" "));
        } else {
          button.removeAttribute("aria-describedby");
        }
      };
      const reconcile = () => {
        const buttons = new Set<HTMLButtonElement>();
        const nodes = document.querySelectorAll<HTMLButtonElement>(triggerSelector);
        for (let index = 0; index < nodes.length; index += 1) {
          const button = nodes.item(index);
          if (button) {
            buttons.add(button);
          }
        }
        let changed = false;
        for (const [button, target] of attached) {
          if (!buttons.has(button) || target.container.parentElement !== button) {
            release(target);
            attached.delete(button);
            changed = true;
          }
        }
        for (const button of buttons) {
          let target = attached.get(button);
          if (!target) {
            const container = document.createElement("span");
            serial += 1;
            container.id = `${id}-rate-${serial}`;
            container.dataset.liveOutputRate = "";
            // Keep pointer clicks on the host button, not the overlay's portal ancestry.
            container.style.pointerEvents = "none";
            button.append(container);
            target = { button, container };
            attached.set(button, target);
            changed = true;
          }
          const { container } = target;
          const descriptions = (button.getAttribute("aria-describedby") ?? "")
            .split(/\s+/u)
            .filter(Boolean);
          if (!descriptions.includes(container.id)) {
            button.setAttribute("aria-describedby", [...descriptions, container.id].join(" "));
          }
        }
        if (changed) {
          setTargets([...attached.values()]);
        }
      };
      const observer = new MutationObserver((records) => {
        if (
          records.some((record) => {
            const element =
              record.target.nodeType === 1
                ? (record.target as Element)
                : record.target.parentElement;
            if (element?.closest("[data-live-output-rate]")) {
              return false;
            }
            if (element?.closest(itemSelector)) {
              return true;
            }
            if (record.type === "attributes" && record.attributeName === "data-footer-item") {
              return true;
            }
            const matchesItem = (node: Node) =>
              node instanceof Element &&
              (node.matches(itemSelector) || node.querySelector(itemSelector));
            return (
              Array.prototype.some.call(record.addedNodes, matchesItem) ||
              Array.prototype.some.call(record.removedNodes, matchesItem)
            );
          })
        ) {
          reconcile();
        }
      });
      observer.observe(document.body, {
        attributeFilter: ["data-footer-item", "aria-describedby"],
        attributes: true,
        childList: true,
        subtree: true,
      });
      reconcile();
      return () => {
        observer.disconnect();
        for (const target of attached.values()) {
          release(target);
        }
      };
    }, [id]);
    return (
      <>
        <style>{`${triggerSelector} { width: auto; gap: 4px; }`}</style>
        {targets.length > 0 && <RateBadges targets={targets} getOwner={getOwner} />}
      </>
    );
  };
  return {
    activate: () => {
      if (open) {
        open();
      } else {
        pending = true;
      }
    },
    component: Overlay,
  };
};
