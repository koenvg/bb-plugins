import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import server from "./server.js";
import { readSpeedEffect, lightSpeedPreset, speedPreset } from "./speed-settings.js";

describe("Live speed-border settings", () => {
  it("declares a host-rendered selector and opt-in Electric choice", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "compose-chat" });
    server(bb);
    expect(harness.registrations.settingsDescriptors.speedBorder).toMatchObject({
      default: "Glow",
      options: ["Glow", "Electric", "Off"],
      type: "select",
    });
    expect(harness.registrations.settingsDescriptors.electricMotion).toMatchObject({
      default: true,
      type: "boolean",
    });
    await harness.behavior.setSettings({ electricMotion: false, speedBorder: "Electric" });
    await expect(harness.behavior.setSettings({ speedBorder: "broken" })).rejects.toThrow();
    await harness.lifecycle.dispose();
  });
  it("copies the light-mode preset without changing the dark preset", () => {
    expect(lightSpeedPreset).toEqual({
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
    });
  });
  it("copies the approved colors and parameters without reading draft data", () => {
    expect(speedPreset).toEqual({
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
    });
  });
  it("uses Glow by default and rejects malformed persisted choices safely", () => {
    expect(readSpeedEffect(undefined)).toBe("Glow");
    expect(readSpeedEffect("Electric")).toBe("Electric");
    for (const value of ["Off", "", "broken", true, 9, null, {}]) {
      expect(readSpeedEffect(value)).toBe("Off");
    }
  });
});
