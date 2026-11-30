import { useId, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { errorMessage } from "../../shared/errors.js";

export const COLOR_PALETTE = [
  { value: "slateblue", label: "Indigo" },
  { value: "steelblue", label: "Blue" },
  { value: "lightseagreen", label: "Teal" },
  { value: "mediumseagreen", label: "Green" },
  { value: "goldenrod", label: "Yellow" },
  { value: "sandybrown", label: "Orange" },
  { value: "indianred", label: "Red" },
  { value: "palevioletred", label: "Pink" },
  { value: "mediumpurple", label: "Purple" },
  { value: "slategray", label: "Gray" },
] as const;

export const DEFAULT_COLOR = COLOR_PALETTE[0].value;

export const derivePrefix = function derivePrefix(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);
  const raw =
    words.length >= 2 ? words.map((word) => word[0]).join("") : (words[0] ?? "").slice(0, 3);
  return raw.replace(/^[0-9]+/, "").slice(0, 10);
};

export const describeCreateProjectError = function describeCreateProjectError(
  error: unknown,
): string {
  const message = errorMessage(error);
  if (message.includes("UNIQUE") && message.includes("prefix")) {
    return "That prefix is already used by another project.";
  }
  return message;
};

export const ColorSwatchPicker = ({
  value,
  onChange,
}: {
  value: string;
  onChange: (color: string, interaction: "navigate" | "activate") => void;
}) => {
  const name = useId();
  const buttons = useRef<(HTMLInputElement | null)[]>([]);
  // Exact custom colors stay unselected; Indigo is their keyboard entry point.
  const entryIndex = Math.max(
    0,
    COLOR_PALETTE.findIndex((swatch) => swatch.value === value),
  );
  return (
    <div role="radiogroup" aria-label="Color" className="flex flex-wrap gap-1.5">
      {COLOR_PALETTE.map((swatch, index) => (
        <input
          key={swatch.value}
          ref={(button) => {
            buttons.current[index] = button;
          }}
          tabIndex={index === entryIndex ? 0 : -1}
          type="radio"
          name={name}
          checked={value === swatch.value}
          aria-label={swatch.label}
          title={swatch.label}
          onChange={() => onChange(swatch.value, "activate")}
          onClick={() => {
            if (value === swatch.value) {
              onChange(swatch.value, "activate");
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onChange(swatch.value, "activate");
              return;
            }
            const step =
              event.key === "ArrowRight" || event.key === "ArrowDown"
                ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? -1
                  : 0;
            if (step === 0 || event.currentTarget.matches(":disabled")) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            const nextIndex = (index + step + COLOR_PALETTE.length) % COLOR_PALETTE.length;
            buttons.current[nextIndex]?.focus();
            const next = COLOR_PALETTE[nextIndex];
            if (!next) {
              throw new Error("Color palette index out of range");
            }
            onChange(next.value, "navigate");
          }}
          className={cn(
            "size-5 appearance-none rounded-md",
            value === swatch.value && "ring-2 ring-ring ring-offset-2 ring-offset-background",
          )}
          style={{ backgroundColor: swatch.value }}
        />
      ))}
    </div>
  );
};

export const CheckboxField = ({
  checked,
  onCheckedChange,
  label,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
}) => {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange(event.currentTarget.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden
        className={cn(
          "flex size-3.5 items-center justify-center rounded-sm border peer-focus-visible:outline-2 peer-focus-visible:outline-ring",
          checked ? "border-primary bg-primary text-primary-foreground" : "border-input",
        )}
      >
        {checked ? <Icon name="Check" className="size-3" /> : null}
      </span>
      {label}
    </label>
  );
};

export const Field = ({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) => {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
};
