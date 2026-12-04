export const RESET = "ol,ul,menu { list-style:none; padding:0; margin:0; }";

export const measure = function measure(root: HTMLElement) {
  const rect = (target: Element | string) => {
    const e = typeof target === "string" ? root.querySelector(target) : target;
    if (!e) {
      throw new Error("Markdown reader UI fixture is incomplete");
    }
    const r = e.getBoundingClientRect();
    return { bottom: r.bottom, height: r.height, right: r.right, width: r.width, x: r.x, y: r.y };
  };
  const lists = Array.from(
    root.querySelectorAll<HTMLOListElement | HTMLUListElement>(".mr-prose ol,.mr-prose ul"),
    (e) => ({
      footnote: !!e.closest("[data-footnotes]"),
      indent: Number(
        getComputedStyle(e).paddingLeft.match(
          /^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u,
        )?.[0],
      ),
      items: Array.from(e.children, (li) => ({
        disabled: li.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled ?? null,
        display: getComputedStyle(li).display,
        task: li.classList.contains("task-list-item"),
        type: getComputedStyle(li).listStyleType,
      })),
      nested: !!e.closest("li"),
      start: "start" in e ? e.start : null,
      tag: e.tagName,
      type: getComputedStyle(e).listStyleType,
    }),
  );
  const toolbar = root.querySelector(".mr-toolbar");
  const outsideList = document.querySelector("#outside-list");
  if (!toolbar || !outsideList) {
    throw new Error("Markdown reader UI fixture is incomplete");
  }
  const identity = root.querySelector<HTMLElement>(".mr-identity");
  const actions = root.querySelector(".mr-reader-actions");
  const filename = root.querySelector(".mr-filename");
  const directory = root.querySelector(".mr-path");
  const outline = toolbar.querySelector('button[aria-label="Outline"]');
  return {
    actions: actions ? rect(actions) : null,
    buttons: Array.from(toolbar.querySelectorAll("button"), (b) => ({
      name: b.getAttribute("aria-label") || b.textContent,
      ...rect(b),
    })),
    directorySize: directory ? getComputedStyle(directory).fontSize : null,
    documentWidth: document.documentElement.scrollWidth,
    filename: filename?.textContent,
    filenameSize: filename ? getComputedStyle(filename).fontSize : null,
    fullPath: identity?.getAttribute("aria-label"),
    identity: identity ? rect(identity) : null,
    lists,
    outlineBackground:
      root.querySelector('button[aria-pressed="true"]') && outline
        ? getComputedStyle(outline).backgroundColor
        : null,
    outsideType: getComputedStyle(outsideList).listStyleType,
    scrollWidth: root.scrollWidth,
    title: identity?.title,
    toolbar: rect(toolbar),
    view: rect(".mr-view-controls"),
    viewport: innerWidth,
    width: root.clientWidth,
  };
};
