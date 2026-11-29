export const reportMeasures = function reportMeasures() {
  const root = document.querySelector<HTMLElement>(".md-document");
  const prose = root?.querySelector<HTMLElement>(".mr-prose");
  const panel = root?.closest(".attachment-preview");
  const body = panel?.querySelector<HTMLElement>(".attachment-preview-body");
  const code = prose?.querySelector("pre");
  if (!root || !prose || !panel || !body || !code) {
    throw new Error("Missing report preview markup");
  }
  const codeStyle = getComputedStyle(code);
  const styles = getComputedStyle(prose);
  const measure = (selector: string) =>
    Array.from(prose.querySelectorAll(selector), (element) => ({
      overflow: getComputedStyle(element).overflowX,
      scrollWidth: element.scrollWidth,
      width: element.clientWidth,
    }));
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    throw new Error("Missing report canvas context");
  }
  const background = (element: Element) => {
    const ancestors: Element[] = [];
    for (let current: Element | null = element; current; current = current.parentElement) {
      ancestors.unshift(current);
    }
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "white";
    context.fillRect(0, 0, 1, 1);
    for (const ancestor of ancestors) {
      context.fillStyle = getComputedStyle(ancestor).backgroundColor;
      context.fillRect(0, 0, 1, 1);
    }
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  };
  const channelWeights = [0.2126, 0.7152, 0.0722];
  const luminance = (rgba: number[]) =>
    rgba.slice(0, 3).reduce((sum, value, index) => {
      const v = value / 255;
      return (
        sum +
        (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * (channelWeights[index] ?? 0)
      );
    }, 0);
  const contrast = (element: Element) => {
    const bg = background(element);
    const color = getComputedStyle(element).color;
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const fg = Array.from(context.getImageData(0, 0, 1, 1).data);
    const a = luminance(fg);
    const b = luminance(bg);
    return {
      background: bg,
      color,
      foreground: fg,
      ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
    };
  };
  return {
    body: {
      height: body.clientHeight,
      overflow: getComputedStyle(body).overflowY,
      scrollHeight: body.scrollHeight,
    },
    bodyContrast: contrast(prose),
    code: measure("pre"),
    codeFont: codeStyle.fontFamily,
    codeLineHeight: codeStyle.lineHeight,
    codeSize: codeStyle.fontSize,
    controls: Array.from(
      panel.querySelectorAll(".attachment-preview-toolbar button, .attachment-preview-toolbar a"),
    ).map((control) => {
      const rect = control.getBoundingClientRect();
      return {
        inside:
          rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
        name: control.textContent,
      };
    }),
    documentWidth: root.clientWidth,
    headings: Array.from(prose.querySelectorAll("h1,h2,h3,h4,h5,h6")).map((heading) => {
      const style = getComputedStyle(heading);
      return {
        above: style.marginTop,
        below: style.marginBottom,
        font: style.fontSize,
        tag: heading.tagName,
        text: heading.textContent,
      };
    }),
    pageClientWidth: document.documentElement.clientWidth,
    pageWidth: document.documentElement.scrollWidth,
    prose: {
      font: styles.fontSize,
      lineHeight: styles.lineHeight,
      scrollWidth: prose.scrollWidth,
      width: prose.clientWidth,
    },
    radius: codeStyle.borderRadius,
    tables: measure(".mr-table-scroll"),
    tokens: Array.from(prose.querySelectorAll("pre .token")).map((token) => ({
      class: token.className,
      text: token.textContent,
      ...contrast(token),
    })),
    viewport: innerWidth,
  };
};

export const sentinelMeasures = function sentinelMeasures() {
  return Array.from(
    document.querySelectorAll(
      ".fixture-editor h2, .fixture-editor p, .fixture-editor code, .fixture-chat h2, .fixture-chat pre, .fixture-chat code, .fixture-chat td",
    ),
  ).map((element) => {
    const style = getComputedStyle(element);
    return {
      background: style.backgroundColor,
      decoration: style.textDecorationLine,
      font: style.fontSize,
      lineHeight: style.lineHeight,
      margin: style.margin,
      padding: style.padding,
      tag: element.tagName,
      weight: style.fontWeight,
    };
  });
};
