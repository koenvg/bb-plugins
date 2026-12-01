import type { PluginSettingDescriptors } from "@get-bb/plugin-sdk";

/** User-approved preset; only effect selection and electric motion are settings. */
export const speedPreset = {
  arcs: 2,
  chaos: 0.08,
  fastColor: "#c8a260",
  fps: 15,
  glow: 0.25,
  glowColor: "#d6ad68",
  glowIntensity: 0.6,
  glowRadius: 32,
  intensity: 0.4,
  speed: 1,
  thickness: 1,
  ultraColor: "#e4ba6d",
} as const;

export const lightSpeedPreset = {
  arcs: 1.5,
  chaos: 0.14,
  fastColor: "#7fc9df",
  fps: 15,
  glow: 0.4,
  glowColor: "#7fc9df",
  glowIntensity: 0.6,
  glowRadius: 32,
  intensity: 0.6,
  speed: 1,
  thickness: 0.8,
  ultraColor: "#96d3e5",
} as const;

export const speedSettings = {
  electricMotion: {
    default: true,
    description: "15 fps maximum. Hidden composers and reduced-motion preferences stop animation.",
    label: "Animate Electric border",
    type: "boolean",
  },
  speedBorder: {
    default: "Glow",
    description:
      "Glow is idle-free. Electric renders continuously while a visible composer uses Fast or Ultrafast. Choose Glow or Off if CPU/GPU usage rises.",
    label: "Speed border effect",
    options: ["Glow", "Electric", "Off"],
    type: "select",
  },
} satisfies PluginSettingDescriptors;

export type SpeedEffect = "Glow" | "Electric" | "Off";
export const readSpeedEffect = function readSpeedEffect(value: unknown): SpeedEffect {
  if (value === undefined) {
    return "Glow";
  }
  return value === "Glow" || value === "Electric" ? value : "Off";
};
