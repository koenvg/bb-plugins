import type { Rect, Viewport } from "./annotation";

export const CROP_PADDING_RATIO = 0.1;
export const MIN_CROP_PADDING = 120;
export const FULL_VIEW_AREA_RATIO = 0.6;

export interface Size {
  width: number;
  height: number;
}

export interface CropPlan {
  scale: number;
  source: Rect;
  box: Rect;
}

export const clipRect = function clipRect(rect: Rect, bounds: Size): Rect {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(bounds.width, rect.x + rect.width);
  const bottom = Math.min(bounds.height, rect.y + rect.height);
  return { height: Math.max(0, bottom - top), width: Math.max(0, right - left), x: left, y: top };
};

export const planCrop = function planCrop(box: Rect, viewport: Viewport, image: Size): CropPlan {
  const target = clipRect(box, viewport);
  const padX = Math.max(viewport.width * CROP_PADDING_RATIO, MIN_CROP_PADDING);
  const padY = Math.max(viewport.height * CROP_PADDING_RATIO, MIN_CROP_PADDING);
  let crop = clipRect(
    {
      height: target.height + 2 * padY,
      width: target.width + 2 * padX,
      x: target.x - padX,
      y: target.y - padY,
    },
    viewport,
  );
  if (crop.width * crop.height > FULL_VIEW_AREA_RATIO * viewport.width * viewport.height) {
    crop = { height: viewport.height, width: viewport.width, x: 0, y: 0 };
  }
  const scale = image.width / viewport.width;
  const source = clipRect(
    {
      height: Math.round(crop.height * scale),
      width: Math.round(crop.width * scale),
      x: Math.round(crop.x * scale),
      y: Math.round(crop.y * scale),
    },
    image,
  );
  return {
    box: {
      height: target.height * scale,
      width: target.width * scale,
      x: (target.x - crop.x) * scale,
      y: (target.y - crop.y) * scale,
    },
    scale,
    source,
  };
};

export const placeLabel = function placeLabel(
  box: Rect,
  label: Size,
  canvas: Size,
  gap: number,
): { x: number; y: number } {
  const clampX = (x: number) => Math.min(Math.max(0, x), Math.max(0, canvas.width - label.width));
  const clampY = (y: number) => Math.min(Math.max(0, y), Math.max(0, canvas.height - label.height));
  const above = box.y - gap - label.height;
  if (above >= 0) {
    return { x: clampX(box.x), y: above };
  }
  const below = box.y + box.height + gap;
  if (below + label.height <= canvas.height) {
    return { x: clampX(box.x), y: below };
  }
  const right = box.x + box.width + gap;
  if (right + label.width <= canvas.width) {
    return { x: right, y: clampY(box.y) };
  }
  const left = box.x - gap - label.width;
  if (left >= 0) {
    return { x: left, y: clampY(box.y) };
  }
  return { x: clampX(box.x + gap), y: clampY(box.y + gap) };
};
