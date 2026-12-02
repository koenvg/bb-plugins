const PALETTE = [
  "#2563EB",
  "#7C3AED",
  "#C026D3",
  "#DB2777",
  "#DC2626",
  "#EA580C",
  "#CA8A04",
  "#16A34A",
  "#059669",
  "#0891B2",
  "#0284C7",
  "#4F46E5",
] as const;

export interface ProjectBadge {
  background: string;
  foreground: "#000000" | "#FFFFFF";
  letter: string;
}

const luminance = (hex: string) => {
  const light = (at: number) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * light(1) + 0.7152 * light(3) + 0.0722 * light(5);
};

export const readableOn = function readableOn(background: string): ProjectBadge["foreground"] {
  const light = luminance(background);
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#FFFFFF";
};

const mixCodeUnit = function mixCodeUnit(hash: number, unit: number): number {
  let low = (hash + 2 ** 32) % 2 ** 16;
  let mixed = hash;
  let remaining = unit;
  for (let place = 1; remaining > 0; place *= 2) {
    if (remaining % 2 === 1) {
      mixed += low % 2 === 0 ? place : -place;
    }
    low = Math.floor(low / 2);
    remaining = Math.floor(remaining / 2);
  }
  return mixed;
};

export const projectBadge = function projectBadge(projectId: string, name: string): ProjectBadge {
  let hash = 0x81_1c_9d_c5;
  for (const codeUnit of projectId.split("")) {
    hash = Math.imul(mixCodeUnit(hash, codeUnit.codePointAt(0) ?? 0), 0x01_00_01_93);
  }
  const unsignedHash = hash < 0 ? hash + 2 ** 32 : hash;
  const background = PALETTE[unsignedHash % PALETTE.length] ?? PALETTE[0];
  return {
    background,
    foreground: readableOn(background),
    letter: [...name.trim()][0]?.toLocaleUpperCase() ?? "?",
  };
};
