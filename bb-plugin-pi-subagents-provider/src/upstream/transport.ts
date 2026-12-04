import type { Transport } from "./checker.ts";

const origin = "https://api.github.com";
const byteLimits = { responseBytes: 4 * 1024 * 1024, totalBytes: 32 * 1024 * 1024 };

const paginationTargetPage = function paginationTargetPage(href: string, current: URL): string {
  let target: URL;
  try {
    target = new URL(href);
  } catch {
    throw new Error("Invalid upstream pagination");
  }
  // Numeric repository routes are hints only. Requests stay on the caller's owner/repository route.
  const alias = /^\/repositories\/[1-9]\d*(?<path>\/.*)$/u.exec(target.pathname);
  const suffix = current.pathname.replace(/^\/repos\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+(?=\/)/u, "");
  const samePath = target.pathname === current.pathname || alias?.[1] === suffix;
  if (target.origin !== origin || !samePath || target.username || target.password || target.hash) {
    throw new Error("Invalid upstream pagination");
  }
  const page = target.searchParams.get("page");
  if (!page || !/^[1-9]\d*$/u.test(page) || !Number.isSafeInteger(Number(page))) {
    throw new Error("Invalid upstream pagination");
  }
  const expected = new URL(current);
  expected.searchParams.set("page", page);
  if (target.searchParams.toString() !== expected.searchParams.toString()) {
    throw new Error("Invalid upstream pagination");
  }
  return page;
};

const hasNextPage = function hasNextPage(link: string | null, current: URL): boolean {
  if (!link) {
    return false;
  }
  const currentPage = current.searchParams.get("page");
  if (
    current.searchParams.size !== 2 ||
    current.searchParams.get("per_page") !== "100" ||
    !currentPage ||
    !/^[1-9]\d*$/u.test(currentPage) ||
    !Number.isSafeInteger(Number(currentPage))
  ) {
    throw new Error("Invalid upstream pagination");
  }
  let next = false;
  let lastPage: number | undefined;
  const relations = new Set<string>();
  for (const part of link.split(",")) {
    const match = /^\s*<(?<url>[^>]+)>;\s*rel="(?<relation>next|prev|first|last)"\s*$/u.exec(part);
    if (!match || relations.has(match[2])) {
      throw new Error("Invalid upstream pagination");
    }
    relations.add(match[2]);
    const page = paginationTargetPage(match[1], current);
    if (match[2] === "first" && Number(page) !== 1) {
      throw new Error("Invalid upstream pagination");
    }
    if (match[2] === "prev" && Number(page) !== Number(currentPage) - 1) {
      throw new Error("Invalid upstream pagination");
    }
    if (match[2] === "last") {
      lastPage = Number(page);
    }
    if (match[2] === "next") {
      if (Number(page) !== Number(current.searchParams.get("page")) + 1) {
        throw new Error("Incomplete upstream pagination");
      }
      next = true;
    }
  }
  if (
    lastPage !== undefined &&
    (lastPage < Number(current.searchParams.get("page")) ||
      lastPage > Number(current.searchParams.get("page")) !== next)
  ) {
    throw new Error("Incomplete upstream pagination");
  }
  return next;
};

/** No credentials, retries, disk cache, redirects, or downloaded code execution. */
export const githubTransport = function githubTransport(
  fetcher: typeof fetch = fetch,
  bounds = byteLimits,
): Transport {
  let total = 0;
  for (const key of ["responseBytes", "totalBytes"] as const) {
    if (!Number.isSafeInteger(bounds[key]) || bounds[key] < 1 || bounds[key] > byteLimits[key]) {
      throw new Error("Invalid transport bounds");
    }
  }
  return async (path, signal) => {
    if (
      !/^\/repos\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\/(?:branches|compare|commits|git\/trees)\//u.test(
        path,
      )
    ) {
      throw new Error("Invalid upstream request");
    }
    const url = new URL(path, origin);
    if (url.origin !== origin || url.username || url.password || url.hash) {
      throw new Error("Invalid upstream request");
    }
    const response = await fetcher(url.href, {
      credentials: "omit",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      method: "GET",
      redirect: "error",
      signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return { data: null, next: false, status: response.status };
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Missing upstream body");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      {
        const runStep = async () => {
          const { value, done } = await reader.read();
          if (done) {
            return { kind: "break" } as const;
          }
          size += value.byteLength;
          total += value.byteLength;
          if (size > bounds.responseBytes || total > bounds.totalBytes) {
            throw new Error("Upstream response bound exhausted");
          }
          chunks.push(value);
        };
        for await (const stepResult of (async function* responseChunks() {
          while (true) {
            yield runStep();
          }
        })()) {
          if (stepResult?.kind === "break") {
            break;
          }
        }
      }
      const bytes = Buffer.concat(chunks);
      let body: string;
      try {
        body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("Invalid upstream UTF-8");
      }
      let data: unknown;
      try {
        data = JSON.parse(body);
      } catch {
        throw new Error("Invalid upstream JSON");
      }
      return { data, next: hasNextPage(response.headers.get("link"), url), status: 200 };
    } finally {
      await reader.cancel();
    }
  };
};
