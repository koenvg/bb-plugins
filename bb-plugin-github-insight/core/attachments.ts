import { ASSET_ID } from "./signed-media";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface Attachment {
  alt: string;
  url: string;
}

export interface AttachSpec {
  path: string;
  alt: string;
}

const ascii = function ascii(text: string): number[] {
  return [...Buffer.from(text, "ascii")];
};

const IMAGE_TYPES = [
  {
    extension: ".png",
    magic: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    named: /\.png$/iu,
    type: "image/png",
  },
  { extension: ".jpg", magic: [[0xff, 0xd8, 0xff]], named: /\.jpe?g$/iu, type: "image/jpeg" },
  {
    extension: ".gif",
    magic: [ascii("GIF87a"), ascii("GIF89a")],
    named: /\.gif$/iu,
    type: "image/gif",
  },
] as const;

export type ImageContentType = (typeof IMAGE_TYPES)[number]["type"];

const ATTACHMENT_URL = new RegExp(
  `^https://github\\.com/user-attachments/assets/${ASSET_ID}$`,
  "u",
);
const IMG_TAG = /<[iI][mM][gG]\b[^>]*>/gu;
const ATTRIBUTE = /(?<![\w-])(?<name>[aA][lL][tT]|[sS][rR][cC])="(?<value>[^"]*)"/gu;

const stem = function stem(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

const baseName = function baseName(path: string): string {
  return path.split(/[\\/]/u).at(-1) ?? path;
};

export const parseAttachSpec = function parseAttachSpec(raw: string): AttachSpec {
  const hash = raw.indexOf("#");
  const path = hash === -1 ? raw : raw.slice(0, hash);
  return { alt: hash === -1 ? stem(baseName(path)) : raw.slice(hash + 1), path };
};

export const imageContentType = function imageContentType(
  bytes: Uint8Array,
): ImageContentType | null {
  const found = IMAGE_TYPES.find(({ magic }) =>
    magic.some((prefix) => prefix.every((byte, index) => bytes[index] === byte)),
  );
  return found?.type ?? null;
};

export const attachmentFileName = function attachmentFileName(
  path: string,
  type: ImageContentType,
): string {
  const name = baseName(path);
  const format = IMAGE_TYPES.find((entry) => entry.type === type);
  if (!format) {
    throw new Error(`Unsupported attachment type: ${type}`);
  }
  return format.named.test(name) ? name : `${stem(name)}${format.extension}`;
};

const escapeHtml = function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
};

export const attachmentTag = function attachmentTag({ alt, url }: Attachment): string {
  return `<img alt="${escapeHtml(alt)}" src="${url}">`;
};

export const withAttachments = function withAttachments(
  body: string,
  images: readonly Attachment[],
): string {
  if (images.length === 0) {
    return body;
  }
  const tags = images.map(attachmentTag).join("\n");
  const text = body.trimEnd();
  return text === "" ? tags : `${text}\n\n${tags}`;
};

export const isAttachmentUrl = function isAttachmentUrl(url: string): boolean {
  return ATTACHMENT_URL.test(url);
};

const unescapeHtml = function unescapeHtml(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
};

export const draftAttachments = function draftAttachments(body: string): Attachment[] {
  const attachments: Attachment[] = [];
  for (const [tag] of body.matchAll(IMG_TAG)) {
    const attributes = new Map(
      [...tag.matchAll(ATTRIBUTE)].map(([, name, value]) => [name.toLowerCase(), value]),
    );
    const url = attributes.get("src");
    if (url === undefined || !isAttachmentUrl(url)) {
      continue;
    }
    attachments.push({ alt: unescapeHtml(attributes.get("alt") ?? ""), url });
  }
  return attachments;
};
