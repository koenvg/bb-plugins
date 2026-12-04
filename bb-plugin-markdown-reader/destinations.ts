import nodePath from "node:path";
import type { ReaderTarget } from "./source";
import { MAX_IMAGES } from "./destination-types";
import type { Destination, DestinationRequest } from "./destination-types";

const { posix, win32 } = nodePath;

export interface DocumentLocation {
  target: ReaderTarget;
  hostId: string;
  rootPath: string;
  documentPath: string;
  environmentId?: string | null;
}
interface LocalImage {
  kind: "local-image";
  relative: string;
}
type Resolved = Destination | LocalImage;
const rejected = (reason = "Unsupported or unsafe destination."): Destination => ({
  kind: "rejected",
  reason,
});
const raster = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/iu;

// Called after URL decoding succeeds. Share the encoded-path policy for all destinations.
const unsafeEncodedPath = function unsafeEncodedPath(encodedPath: string): boolean {
  return (
    decodeURIComponent(encodedPath).includes("%") ||
    /%2f|%5c/iu.test(encodedPath) ||
    encodedPath
      .split("/")
      .some((part) => part.includes("%") && [".", ".."].includes(decodeURIComponent(part)))
  );
};
const resolveExternal = function resolveExternal(
  url: string,
  decoded: string,
  image: boolean,
): Destination {
  if (!/^[hH][tT][tT][pP][sS]?:\/\/[^/?#]+(?:[/?#]|$)/u.test(url) || decoded.includes("%")) {
    return rejected();
  }
  const [encodedPath] = url.replace(/^[hH][tT][tT][pP][sS]?:\/\/[^/?#]+/u, "").split(/[?#]/u, 1);
  if (unsafeEncodedPath(encodedPath)) {
    return rejected();
  }
  try {
    const external = new URL(url);
    if (!external.hostname || external.username || external.password) {
      return rejected();
    }
    if (
      image &&
      /\.(?:[sS][vV][gG]|[hH][tT][mM][lL]?|[pP][dD][fF]|[tT][iI][fF][fF]?)$/u.test(
        external.pathname,
      )
    ) {
      return rejected();
    }
    return image
      ? { kind: "image", remote: true, url: external.href }
      : { kind: "external-url", url: external.href };
  } catch {
    return rejected();
  }
};

const localFile = function localFile(
  location: DocumentLocation,
  absolute: string,
  relative: string,
): Destination {
  const { source } = location.target;
  if (source.kind === "workspace") {
    return location.environmentId
      ? {
          hostId: location.hostId,
          kind: "local-file",
          target: {
            environmentId: location.environmentId,
            kind: "workspace",
            path: relative,
          },
        }
      : rejected("BB file navigation needs a workspace environment. Use BB preview.");
  }
  if (source.kind === "thread-storage" && source.threadId) {
    return {
      hostId: location.hostId,
      kind: "local-file",
      target: {
        kind: "thread-storage",
        path: relative,
        threadId: source.threadId,
      },
    };
  }
  return {
    hostId: location.hostId,
    kind: "local-file",
    target: { hostId: location.hostId, kind: "host", path: absolute },
  };
};

const hasUnsafeUrlCharacter = function hasUnsafeUrlCharacter(
  value: string,
  allowSpace: boolean,
): boolean {
  const minimum = allowSpace ? 0x20 : 0x21;
  for (const character of value) {
    const code = character.codePointAt(0);
    if (character === "\\" || code === 0x7f || (code !== undefined && code < minimum)) {
      return true;
    }
  }
  return false;
};

const isDescendant = function isDescendant(relative: string, paths: typeof posix): boolean {
  return (
    !!relative &&
    relative !== ".." &&
    !relative.startsWith(`..${paths.sep}`) &&
    !paths.isAbsolute(relative)
  );
};

const isRelativeReference = function isRelativeReference(decoded: string): boolean {
  return (
    !/^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(decoded) && !decoded.startsWith("/") && !decoded.includes("?")
  );
};

const resolveLocal = function resolveLocal(
  location: DocumentLocation,
  url: string,
  decoded: string,
  image: boolean,
): Resolved {
  if (!isRelativeReference(decoded)) {
    return rejected();
  }
  const hash = url.indexOf("#");
  const encodedPath = hash === -1 ? url : url.slice(0, hash);
  const fragment = hash === -1 ? "" : url.slice(hash);
  if (!encodedPath) {
    return !image && fragment ? { fragment, kind: "fragment" } : rejected();
  }
  let path: string;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    return rejected();
  }
  // Do not permit encoded separators, encoded dot traversal, nested encodings or ADS.
  if (path.includes(":") || unsafeEncodedPath(encodedPath)) {
    return rejected();
  }
  const paths = /^[a-zA-Z]:[\\/]|^\\\\/u.test(location.rootPath) ? win32 : posix;
  const absolute = paths.resolve(paths.dirname(location.documentPath), ...path.split("/"));
  const relative = paths.relative(location.rootPath, absolute);
  if (!isDescendant(relative, paths)) {
    return rejected();
  }
  if (!image && absolute === location.documentPath && fragment) {
    return { fragment, kind: "fragment" };
  }
  if (image) {
    return !fragment && raster.test(path)
      ? { kind: "local-image", relative: relative.split(paths.sep).join("/") }
      : rejected();
  }
  // The SDK has no heading-fragment file-open location. Do not invent source lines.
  if (fragment) {
    return rejected("Cross-file heading fragments are not supported by BB file navigation.");
  }
  return localFile(location, absolute, relative.split(paths.sep).join("/"));
};

/** One policy, used only after the source module has selected the actual host/root. */
const resolve = function resolve(
  location: DocumentLocation,
  { url, image }: DestinationRequest,
): Resolved {
  if (!url || url.trim() !== url || hasUnsafeUrlCharacter(url, false)) {
    return rejected();
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    return rejected();
  }
  if (hasUnsafeUrlCharacter(decoded, true) || /[\uD800-\uDFFF]/u.test(decoded)) {
    return rejected();
  }
  if (/^[hH][tT][tT][pP][sS]?:\/\//u.test(url)) {
    return resolveExternal(url, decoded, image);
  }
  return resolveLocal(location, url, decoded, image);
};

export const resolveDestinations = function resolveDestinations(
  location: DocumentLocation,
  requests: DestinationRequest[],
  imageUrl?: (target: { hostId: string; rootPath: string; path: string }) => Promise<string>,
): Promise<Destination[]> {
  return Promise.try(() => {
    const images = new Set<string>();
    const localUrls = new Map<string, Promise<Destination>>();
    return Promise.all(
      requests.map((request) =>
        Promise.try(() => {
          const result = resolve(location, request);
          if (result.kind === "local-image" || result.kind === "image") {
            const key = result.kind === "local-image" ? result.relative : result.url;
            if (!images.has(key) && images.size >= MAX_IMAGES) {
              return rejected("This document exceeds the 32-image limit.");
            }
            images.add(key);
          }
          if (result.kind !== "local-image") {
            return result;
          }
          const cached = localUrls.get(result.relative);
          if (cached) {
            return cached;
          }
          const pending = (async (): Promise<Destination> => {
            try {
              if (!imageUrl) {
                throw new Error("Image transport unavailable");
              }
              const paths = /^[a-zA-Z]:[\\/]|^\\\\/u.test(location.rootPath) ? win32 : posix;
              const url = await imageUrl({
                hostId: location.hostId,
                path: paths.resolve(location.rootPath, ...result.relative.split("/")),
                rootPath: location.rootPath,
              });
              const asciiUrl = url.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
              if (
                !/^\/api\/v1\/plugins\/markdown-reader\/http\/image\?asset=[a-z\d_-]+$/u.test(
                  asciiUrl,
                )
              ) {
                throw new Error("Invalid image transport");
              }
              return { kind: "image", remote: false, url };
            } catch {
              return rejected("Image preview is unavailable. Refresh to retry.");
            }
          })();
          localUrls.set(result.relative, pending);
          return pending;
        }),
      ),
    );
  });
};
