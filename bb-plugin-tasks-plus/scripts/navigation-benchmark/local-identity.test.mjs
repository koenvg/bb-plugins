import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createFixture } from "./fixture.mjs";
import { descriptionText, qualifiesContent, readFullTicket } from "./local-identity.mjs";

const require = createRequire(new URL("../../package.json", import.meta.url));
const { JSDOM } = require("jsdom");
const task = createFixture("bbp60-navigation-lab").tasks[0];
const good = {
  descriptionText: descriptionText(task.description),
  detailKey: task.key,
  heading: task.title,
  linkHref: "https://example.com/benchmark",
  marker: task.marker,
  rendered: true,
  rowKey: task.key,
  rowTitle: task.title,
  rowVisible: true,
  visible: true,
};
test("complete matching description qualifies", () =>
  assert.equal(qualifiesContent(good, task), true));
for (const [name, patch] of Object.entries({
  hidden: { visible: false },
  hiddenRow: { rowVisible: false },
  missingTail: { descriptionText: good.descriptionText.slice(0, -120) },
  staleContent: { descriptionText: good.descriptionText.replace("before moving", "after moving") },
  unrendered: { rendered: false },
  wrongDetail: { detailKey: "BENCH-2" },
  wrongLink: { linkHref: "https://example.com/wrong" },
  wrongRow: { rowKey: "BENCH-2" },
  wrongRowTitle: { rowTitle: "Wrong row" },
  wrongTitle: { heading: "Wrong title" },
})) {
  test(`qualification rejects ${name}`, () =>
    assert.equal(qualifiesContent({ ...good, ...patch }, task), false));
}
test("nested li/p extraction counts each complete bullet once in DOM order", () => {
  const dom = new JSDOM(
    '<div data-selected="true"><span class="task-list-title">Title</span></div><div data-detail-key="BENCH-1"><div class="bb-tasks-editor" data-variant="doc"><div class="tiptap"><h2>Heading</h2><p>Intro</p><ul><li><p>First</p></li><li>Second</li></ul><p>Tail</p></div></div></div>',
  );
  const state = readFullTicket(dom.window.document, () => ({ detailKey: "BENCH-1" }));
  assert.equal(state.descriptionText, "Heading Intro First Second Tail");
  assert.equal(state.rowTitle, "Title");
  dom.window.close();
});
