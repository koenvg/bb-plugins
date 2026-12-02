import { useId } from "react";

export const ANTIGRAVITY_PROVIDER_ID = "acp-antigravity-acp";

const ANTIGRAVITY_PATH =
  "M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z";

const BASE_FILL = "#3186FF";

interface GradientStop {
  readonly color: string;
  readonly offset: string;
  readonly opacity?: number;
}

interface RadialGlow {
  readonly cx: number;
  readonly cy: number;
  readonly key: string;
  readonly r: number;
  readonly stops: readonly GradientStop[];
}

const GRADIENTS: readonly RadialGlow[] = [
  {
    cx: 10.8,
    cy: 3.6,
    key: "red",
    r: 5.8,
    stops: [
      { color: "#FC413D", offset: "0%" },
      { color: "#F44E3F", offset: "55%", opacity: 0.72 },
      { color: "#FC413D", offset: "100%", opacity: 0 },
    ],
  },
  {
    cx: 7.2,
    cy: 1.6,
    key: "yellow",
    r: 4.5,
    stops: [
      { color: "#FFBA00", offset: "0%" },
      { color: "#FBBC05", offset: "55%", opacity: 0.78 },
      { color: "#FBBC05", offset: "100%", opacity: 0 },
    ],
  },
  {
    cx: 4.2,
    cy: 6.2,
    key: "green",
    r: 4.8,
    stops: [
      { color: "#00B95C", offset: "0%" },
      { color: "#34A853", offset: "55%", opacity: 0.72 },
      { color: "#34A853", offset: "100%", opacity: 0 },
    ],
  },
  {
    cx: 8,
    cy: 10.2,
    key: "blue",
    r: 5.6,
    stops: [
      { color: "#2E7CF6", offset: "0%", opacity: 0.95 },
      { color: "#3186FF", offset: "60%", opacity: 0.45 },
      { color: "#3186FF", offset: "100%", opacity: 0 },
    ],
  },
];

export const AntigravityIcon = ({ className }: { className?: string }) => {
  const idPrefix = useId();
  const clipId = `${idPrefix}-clip`;

  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <defs>
        <clipPath id={clipId}>
          <path d={ANTIGRAVITY_PATH} />
        </clipPath>
        {GRADIENTS.map((glow) => (
          <radialGradient
            key={glow.key}
            id={`${idPrefix}-${glow.key}`}
            cx={glow.cx}
            cy={glow.cy}
            r={glow.r}
            gradientUnits="userSpaceOnUse"
          >
            {glow.stops.map((stop) => (
              <stop
                key={stop.offset}
                offset={stop.offset}
                stopColor={stop.color}
                stopOpacity={stop.opacity}
              />
            ))}
          </radialGradient>
        ))}
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect width="16" height="16" fill={BASE_FILL} />
        {GRADIENTS.map((glow) => (
          <rect key={glow.key} width="16" height="16" fill={`url(#${idPrefix}-${glow.key})`} />
        ))}
      </g>
    </svg>
  );
};
