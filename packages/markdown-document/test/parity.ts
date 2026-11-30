export const measureDocument = function measureDocument() {
  const query = function query<T extends Element>(parent: ParentNode, selector: string): T {
    const node = parent.querySelector<T>(selector);
    if (!node) throw new Error(`Missing parity element: ${selector}`);
    return node;
  };
  const root = query<HTMLElement>(document, ".md-document");
  const prose = query<HTMLElement>(root, ".mr-prose");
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
    width: prose.getBoundingClientRect().width,
    content: prose.textContent,
    headings: Array.from(
      prose.querySelectorAll("h1:not(.sr-only),h2:not(.sr-only),h3:not(.sr-only)"),
      (node) => [node.tagName, node.textContent],
    ),
    styles: Object.fromEntries(
      selectors.map((selector) => {
        const node = query(root, selector);
        const style = getComputedStyle(node);
        return [
          selector,
          Object.fromEntries(
            properties.map((property) => [property, style.getPropertyValue(property)]),
          ),
        ];
      }),
    ),
    codeText: query(root, "pre code").textContent,
    tokens: root.querySelectorAll("pre code .token").length,
    orderedStart: query(root, "ol").getAttribute("start"),
    checkboxes: Array.from(
      root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
      (node) => [node.checked, node.disabled],
    ),
    overflow: {
      page: document.documentElement.scrollWidth > innerWidth,
      code: query(root, "pre").scrollWidth > query(root, "pre").clientWidth,
      table: getComputedStyle(query(root, ".mr-table-scroll")).overflowX,
    },
  };
};
