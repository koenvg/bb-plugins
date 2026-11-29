import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import hostEntry from "../../bb-plugin-github-insight/host";
import { createMediaSigner } from "../../bb-plugin-github-insight/core/signed-media";
import { createReviewService } from "../../bb-plugin-github-insight/review/review-service";

const [owner, repo, out, prNumber] = process.argv.slice(2) as [string, string, string, string];
const number = Number(prNumber);
const handlers = hostEntry.handlers;
const context = { signal: new AbortController().signal } as Parameters<
  typeof handlers.uploadImage
>[1];
const unsupported = (): never => {
  throw new Error("Operation outside live-check scope");
};

const crc32 = function crc32(bytes: Uint8Array) {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return ~c >>> 0;
};
const chunk = function chunk(type: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
const w = 240;
const h = 80;
const raw = Buffer.alloc((w * 3 + 1) * h);
for (let y = 0; y < h; y += 1) {
  for (let x = 0; x < w; x += 1) {
    raw.set([x, 120, 255 - x], y * (w * 3 + 1) + 1 + x * 3);
  }
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(w, 0);
ihdr.writeUInt32BE(h, 4);
ihdr.set([8, 2, 0, 0, 0], 8);
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw)),
  chunk("IEND", new Uint8Array()),
]);
writeFileSync(join(out, "probe.png"), png);
writeFileSync(join(out, "not-image.png"), "hello");

const notImage = await handlers.uploadImage(
  { cwd: out, owner, path: "not-image.png", repo },
  context,
);
console.log("not an image ->", JSON.stringify(notImage));
const uploaded = await handlers.uploadImage({ cwd: out, owner, path: "probe.png", repo }, context);
console.log("upload ->", JSON.stringify(uploaded));
if (!uploaded.ok) {
  process.exit(1);
}

const body = `Gradient probe\n\n<img alt="probe" src="${uploaded.url}">`;
const target = { hostId: "local", openOnBb: false, ref: { number, owner, repo } };
const unwrap = (r: { ok: true; data: unknown } | { ok: false; failure: unknown }) => {
  if (!r.ok) {
    throw new Error(JSON.stringify(r.failure));
  }
  return r.data;
};
const service = createReviewService({
  drafts: {
    comment: unsupported,
    comments: () =>
      Promise.try(() => [
        {
          body,
          commitOid: "x",
          id: "d1",
          line: 1,
          path: "a",
          side: "RIGHT",
          source: "agent",
          startLine: null,
          updatedAt: 0,
        },
      ]),
    delete: unsupported,
    deleteComment: unsupported,
    deleteReviewDrafts: unsupported,
    editComment: unsupported,
    knownDrafts: () => Promise.resolve({}),
    liveDrafts: unsupported,
    save: unsupported,
    saveComment: unsupported,
    saveSummary: unsupported,
    summary: () => Promise.resolve(null),
  },
  fetchPrFilesPage: async (_t: unknown, page: number) =>
    unwrap(await handlers.fetchPrFiles({ number, owner, page, repo }, context)),
  fetchPrHead: async () => unwrap(await handlers.fetchPrHead({ number, owner, repo }, context)),
  fetchReviewThreadsPage: async (_t: unknown, after: string | null) =>
    unwrap(await handlers.fetchReviewThreads({ after, number, owner, repo }, context)),
  markCommentsSeen: unsupported,
  newCommentBasis: unsupported,
  newDraftId: unsupported,
  now: Date.now,
  publishDrafts: unsupported,
  renderMarkdown: async (_t: unknown, text: string) => {
    const r = await handlers.renderMarkdown({ owner, repo, text }, context);
    if (!r.ok) {
      throw new Error(JSON.stringify(r.failure));
    }
    return r.html;
  },
  resolvePr: () => Promise.try(() => ({ kind: "pr", target })),
  sendMessage: unsupported,
  signMedia: createMediaSigner(Date.now),
  viewed: { get: unsupported, update: unsupported },
});
const loaded = await service.loadDrafts("thr");
if (loaded.kind !== "ok") {
  throw new Error(JSON.stringify(loaded));
}
console.log("draftMedia ->", JSON.stringify(loaded.drafts?.draftMedia ?? loaded).slice(0, 220));
const signed = Object.values(loaded.drafts?.draftMedia ?? {})[0] as string | undefined;
if (signed) {
  const res = await fetch(signed);
  const status = res.status;
  const contentType = res.headers.get("content-type");
  const body = await res.arrayBuffer();
  console.log("signed fetch ->", status, contentType, body.byteLength, "bytes");
}
const anon = await fetch(uploaded.url, { redirect: "manual" });
console.log("anonymous original url ->", anon.status);
