export const measureDocument = function measureDocument() {
  const root = document.querySelector<HTMLElement>(".md-document");
  if (!root) {
    throw new Error("Missing parity element: .md-document");
  }
  const query = function query<T extends Element>(selector: string): T {
    const node = root.querySelector<T>(selector);
    if (!node) {
      throw new Error(`Missing parity element: ${selector}`);
    }
    return node;
  };
  const prose = query<HTMLElement>(".mr-prose");
  const selectors = [
    ".mr-prose",
    "h1",
    "h2",
    "h3",
    "p",
    "pre",
    "pre code",
    "th",
    "td",
    "blockquote",
    "ul",
    "ol",
    "li",
    ".mr-image-placeholder, .mr-prose [role='img']",
  ];
  const properties = [
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "letter-spacing",
    "color",
    "background-color",
    "margin-top",
    "margin-bottom",
    "padding-left",
    "padding-right",
    "border-left-width",
    "border-top-width",
    "border-radius",
    "overflow-x",
    "list-style-type",
    "white-space",
  ];
  return {
    checkboxes: Array.from(
      root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
      (node) => [node.checked, node.disabled],
    ),
    codeText: query("pre code").textContent,
    content: prose.textContent,
    headings: Array.from(
      prose.querySelectorAll("h1:not(.sr-only),h2:not(.sr-only),h3:not(.sr-only)"),
      (node) => [node.tagName, node.textContent],
    ),
    orderedStart: query("ol").getAttribute("start"),
    overflow: {
      code: query("pre").scrollWidth > query("pre").clientWidth,
      page: document.documentElement.scrollWidth > innerWidth,
      table: getComputedStyle(query(".mr-table-scroll")).overflowX,
    },
    styles: Object.fromEntries(
      selectors.map((selector) => {
        const node = query(selector);
        const style = getComputedStyle(node);
        return [
          selector,
          Object.fromEntries(
            properties.map((property) => [property, style.getPropertyValue(property)]),
          ),
        ];
      }),
    ),
    tokens: root.querySelectorAll("pre code .token").length,
    width: prose.getBoundingClientRect().width,
  };
};
