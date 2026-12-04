// Controlled fixture measurements, not installed BB theme certification.
export const geometry = function geometry(e: HTMLElement) {
  const query = function query<T extends Element = Element>(
    selector: string,
    root: ParentNode = e,
  ): T {
    const element = root.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Missing fixture element: ${selector}`);
    }
    return element;
  };
  const rect = e.getBoundingClientRect();
  const prose = query(".mr-prose");
  const layout = query<HTMLElement>(".mr-document-layout");
  const lr = layout.getBoundingClientRect();
  const toolbar = query(".mr-toolbar");
  const tr = toolbar.getBoundingClientRect();
  const ps = getComputedStyle(prose);
  const h2 = getComputedStyle(query("h2", prose));
  const image = query<HTMLImageElement>("img", prose);
  const ir = image.getBoundingClientRect();
  const filename = query(".mr-filename", toolbar);
  return {
    buttons: Array.from(toolbar.querySelectorAll("button"), (b) => {
      const r = b.getBoundingClientRect();
      return {
        height: r.height,
        inside:
          r.left >= tr.left && r.right <= tr.right && r.top >= tr.top && r.bottom <= tr.bottom,
        name: b.textContent,
        width: r.width,
      };
    }),
    code: Array.from(prose.querySelectorAll("pre"), (c) => ({
      scrollWidth: c.scrollWidth,
      width: c.clientWidth,
    })),
    documentWidth: document.documentElement.scrollWidth,
    image: {
      height: ir.height,
      naturalHeight: image.naturalHeight,
      naturalWidth: image.naturalWidth,
      width: ir.width,
    },
    layoutWidth: lr.width,
    leftSpace: lr.left - rect.left,
    lineHeight: ps.lineHeight,
    outline: layout.dataset.outline,
    padding: getComputedStyle(query(".mr-content")).padding,
    pathTruncated: filename.scrollWidth > filename.clientWidth,
    proseFont: ps.fontSize,
    proseWidth: prose.clientWidth,
    rightSpace: rect.right - lr.right,
    scrollWidth: e.scrollWidth,
    sectionAbove: h2.marginTop,
    sectionBelow: h2.marginBottom,
    tables: Array.from(prose.querySelectorAll(".mr-table-scroll"), (c) => ({
      scrollWidth: c.scrollWidth,
      width: c.clientWidth,
    })),
    titleLines: query("h1", prose).getBoundingClientRect().height,
    width: e.clientWidth,
  };
};

export const contrast = function contrast() {
  const root = document.querySelector(".markdown-reader");
  const prose = root?.querySelector(".mr-prose");
  const controls = root?.querySelector(".mr-view-controls");
  if (!root || !prose || !controls) {
    throw new Error("Markdown reader contrast fixture is incomplete");
  }
  const canvas = document.createElement("canvas");
  canvas.height = 1;
  canvas.width = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("No canvas context for contrast measurement");
  }
  const pixel = (color: string, base: string | number[] | null = null) => {
    ctx.clearRect(0, 0, 1, 1);
    if (base) {
      ctx.fillStyle = typeof base === "string" ? base : `rgb(${base.slice(0, 3).join(",")})`;
      ctx.fillRect(0, 0, 1, 1);
    }
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  };
  const srgbWeights = [0.2126, 0.7152, 0.0722];
  const ratio = (a: number[], b: number[]) => {
    const [x, y] = [a, b].map((rgba) =>
      rgba
        .slice(0, 3)
        .map((value) => {
          const v = value / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        })
        .reduce((sum, v, i) => sum + v * srgbWeights[i], 0),
    );
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const bg = getComputedStyle(root).backgroundColor;
  const fg = getComputedStyle(prose).color;
  const bodyBg = pixel(bg);
  const bodyFg = pixel(fg, bg);
  const tokens = Array.from(root.querySelectorAll("pre .token"), (t) => {
    const codeBlock = t.closest("pre");
    if (!codeBlock) {
      throw new Error("Code token has no block");
    }
    const surface = getComputedStyle(codeBlock).backgroundColor;
    const background = pixel(surface, bodyBg);
    const foreground = pixel(getComputedStyle(t).color, background);
    return { background, class: t.className, foreground, ratio: ratio(foreground, background) };
  });
  return {
    body: {
      background: bodyBg,
      cssBackground: bg,
      cssForeground: fg,
      foreground: bodyFg,
      ratio: ratio(bodyFg, bodyBg),
    },
    radius: getComputedStyle(controls).borderRadius,
    tokenMin: Math.min(...tokens.map((t) => t.ratio)),
    tokens,
  };
};
