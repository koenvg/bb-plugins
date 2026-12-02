import type { ReactNode } from "react";
import "./viewed-controls.css";

export interface CollapseButtonProps {
  path: string;
  collapsed: boolean;
  onToggle: () => void;
  icons: { collapsed: ReactNode; expanded: ReactNode };
}

export const CollapseButton = ({ path, collapsed, onToggle, icons }: CollapseButtonProps) => {
  return (
    <button
      type="button"
      aria-label={`${collapsed ? "Expand" : "Collapse"} ${path}`}
      aria-expanded={!collapsed}
      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      onClick={onToggle}
    >
      {collapsed ? icons.collapsed : icons.expanded}
    </button>
  );
};

export interface ViewedCheckboxProps {
  path: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

export const ViewedCheckbox = ({
  path,
  checked,
  disabled = false,
  onToggle,
}: ViewedCheckboxProps) => {
  return (
    <label
      className="review-viewed"
      data-checked={checked ? "true" : "false"}
      data-disabled={disabled ? "true" : "false"}
    >
      <span className="review-viewed-box">
        <input
          type="checkbox"
          className="review-viewed-input"
          aria-label={`Viewed ${path}`}
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
        />
        <svg aria-hidden="true" viewBox="0 0 12 12" fill="none" className="review-viewed-check">
          <path
            d="M2.5 6.2 4.9 8.6 9.5 3.6"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      <span>Viewed</span>
    </label>
  );
};
