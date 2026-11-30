import { describe, expect, it } from "vitest";
import { planCrop, placeLabel } from "../lib/geometry";

const viewport = { height: 900, width: 1440 };
const image1x = { height: 900, width: 1440 };

describe("planCrop", () => {
  it("pads a small centered element by 10% of the width and at least 120 px", () => {
    const plan = planCrop({ height: 40, width: 100, x: 670, y: 430 }, viewport, image1x);

    expect(plan.source).toEqual({ height: 280, width: 388, x: 526, y: 310 });
    expect(plan.box).toEqual({ height: 40, width: 100, x: 144, y: 120 });
  });

  it("stops the crop at the viewport edge", () => {
    const plan = planCrop({ height: 40, width: 100, x: 670, y: 0 }, viewport, image1x);

    expect(plan.source.y).toBe(0);
    expect(plan.box.y).toBe(0);
    expect(plan.source.height).toBe(160);
  });

  it("uses the full viewport when the crop covers more than 60% of it", () => {
    const plan = planCrop({ height: 500, width: 900, x: 200, y: 150 }, viewport, image1x);

    expect(plan.source).toEqual({ height: 900, width: 1440, x: 0, y: 0 });
    expect(plan.box).toEqual({ height: 500, width: 900, x: 200, y: 150 });
  });

  it("scales from the capture width for a 2x capture", () => {
    const plan = planCrop({ height: 40, width: 100, x: 670, y: 430 }, viewport, {
      height: 1800,
      width: 2880,
    });

    expect(plan.scale).toBe(2);
    expect(plan.source).toEqual({ height: 560, width: 776, x: 1052, y: 620 });
    expect(plan.box).toEqual({ height: 80, width: 200, x: 288, y: 240 });
  });

  it("clips a box that extends past the viewport", () => {
    const plan = planCrop({ height: 100, width: 100, x: 1400, y: 880 }, viewport, image1x);

    expect(plan.box.width).toBe(40);
    expect(plan.box.height).toBe(20);
    expect(plan.source.x + plan.source.width).toBe(1440);
  });
});

describe("placeLabel", () => {
  const label = { height: 22, width: 20 };
  const canvas = { height: 300, width: 400 };

  it("puts the label above the box when there is room", () => {
    expect(placeLabel({ height: 50, width: 50, x: 100, y: 100 }, label, canvas, 4)).toEqual({
      x: 100,
      y: 74,
    });
  });

  it("puts the label below a box at the top edge", () => {
    expect(placeLabel({ height: 50, width: 50, x: 100, y: 0 }, label, canvas, 4)).toEqual({
      x: 100,
      y: 54,
    });
  });

  it("puts the label beside a box that spans the full height", () => {
    expect(placeLabel({ height: 300, width: 50, x: 100, y: 0 }, label, canvas, 4)).toEqual({
      x: 154,
      y: 0,
    });
  });

  it("falls back to the inside corner when the box fills the canvas", () => {
    expect(placeLabel({ height: 300, width: 400, x: 0, y: 0 }, label, canvas, 4)).toEqual({
      x: 4,
      y: 4,
    });
  });

  it("keeps the label inside the canvas at the right edge", () => {
    expect(placeLabel({ height: 10, width: 10, x: 390, y: 100 }, label, canvas, 4).x).toBe(380);
  });
});
