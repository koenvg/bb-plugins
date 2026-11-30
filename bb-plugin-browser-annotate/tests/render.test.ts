import { describe, expect, it } from "vitest";
import { planCrop } from "../lib/geometry";
import { drawAnnotation, OUTLINE_DARK, OUTLINE_LIGHT } from "../lib/render";
import type { DrawingContext } from "../lib/render";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const fakeContext = function fakeContext() {
  const calls: { op: string; args: unknown[]; style?: unknown; lineWidth?: number }[] = [];
  const ctx = {
    drawImage: (...args: unknown[]) => calls.push({ args, op: "drawImage" }),
    fillRect: (...args: unknown[]) => calls.push({ args, op: "fillRect", style: ctx.fillStyle }),
    fillStyle: "",
    fillText: (...args: unknown[]) => calls.push({ args, op: "fillText", style: ctx.fillStyle }),
    font: "",
    lineWidth: 1,
    measureText: (text: string) => ({ width: 8 * text.length }) as TextMetrics,
    strokeRect: (...args: unknown[]) =>
      calls.push({ args, lineWidth: ctx.lineWidth, op: "strokeRect", style: ctx.strokeStyle }),
    strokeStyle: "",
    textBaseline: "alphabetic" as CanvasTextBaseline,
  };
  return { calls, ctx: ctx as unknown as DrawingContext };
};

const image = {} as CanvasImageSource;
const viewport = { height: 900, width: 1440 };
const box = { height: 40, width: 100, x: 670, y: 430 };

describe("drawAnnotation", () => {
  it.each([
    [1, { height: 900, width: 1440 }],
    [2, { height: 1800, width: 2880 }],
  ])("draws the crop and a dark and a light outline just outside the box at %ix", (scale, size) => {
    const { ctx, calls } = fakeContext();
    const plan = planCrop(box, viewport, size);

    drawAnnotation(ctx, image, plan, 3);

    const { source } = plan;
    expect(calls[0]).toEqual({
      args: [
        image,
        source.x,
        source.y,
        source.width,
        source.height,
        0,
        0,
        source.width,
        source.height,
      ],
      op: "drawImage",
    });
    const lineWidth = 2 * scale;
    const strokes = calls.filter((call) => call.op === "strokeRect");
    expect(strokes.map((stroke) => [stroke.style, stroke.lineWidth])).toEqual([
      [OUTLINE_DARK, lineWidth],
      [OUTLINE_LIGHT, lineWidth],
    ]);
    expect(strokes[0].args).toEqual([
      plan.box.x - lineWidth / 2,
      plan.box.y - lineWidth / 2,
      plan.box.width + lineWidth,
      plan.box.height + lineWidth,
    ]);
    expect(strokes[1].args).toEqual([
      plan.box.x - lineWidth * 1.5,
      plan.box.y - lineWidth * 1.5,
      plan.box.width + lineWidth * 3,
      plan.box.height + lineWidth * 3,
    ]);
  });

  it("fills only the number label, outside the outline", () => {
    const { ctx, calls } = fakeContext();
    const plan = planCrop(box, viewport, { height: 900, width: 1440 });

    drawAnnotation(ctx, image, plan, 12);

    const fills = calls.filter((call) => call.op === "fillRect");
    expect(fills.map((fill) => fill.style)).toEqual([OUTLINE_LIGHT, OUTLINE_DARK]);
    const [, y, , height] = fills[0].args as number[];
    expect(y + height).toBeLessThanOrEqual(plan.box.y - 4);
    expect(requireFixtureValue(calls.find((call) => call.op === "fillText")).args[0]).toBe("12");
  });
});
