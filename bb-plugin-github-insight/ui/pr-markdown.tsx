import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Markdown, useRpc } from "@get-bb/plugin-sdk/app";
import { imageBlobResult } from "../../review-ui/image-diff";
import type { rpcContract } from "../contract";
import { repoFileFromRawUrl } from "../core/repo-file";
import type { RepoFile } from "../core/repo-file";

const VIDEO_TAG = /<video\b[^>]*?(?<![\w-])src="(?<source>[^"]+)"[^>]*>\s*<\/video>/gu;
const MARKDOWN_IMAGE =
  /!\[(?<altText>[^\]]*)\]\(\s*<?(?<destination>[^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/gu;
const HTML_IMAGE = /<[iI][mM][gG]\b[^>]*>/gu;
const SLOT_ID = "pr-media-";
const RENDERED_SLOT_ID = `user-content-${SLOT_ID}`;

const RepoImageThreadContext = createContext<string | null>(null);
export const RepoImageThreadProvider = RepoImageThreadContext.Provider;

const useRepoImageThread = function useRepoImageThread(): string {
  const threadId = useContext(RepoImageThreadContext);
  if (threadId === null) {
    throw new Error("RepoImage needs a RepoImageThreadProvider");
  }
  return threadId;
};

type Media = { kind: "video"; src: string } | { kind: "image"; file: RepoFile; alt: string };

interface MediaSlots {
  markdown: string;
  media: readonly Media[];
}

const attribute = function attribute(tag: string, name: string): string | undefined {
  return new RegExp(`(?<![\\w-])${name}="([^"]*)"`, "u").exec(tag)?.[1]?.replaceAll("&amp;", "&");
};

const withMediaSlots = function withMediaSlots(content: string): MediaSlots {
  const media: Media[] = [];
  const slot = (item: Media) => {
    media.push(item);
    return `<span id="${SLOT_ID}${media.length - 1}"></span>`;
  };
  const repoImage = (original: string, src: string | undefined, alt: string) => {
    const file = src === undefined ? null : repoFileFromRawUrl(src);
    return file === null ? original : slot({ alt, file, kind: "image" });
  };
  const markdown = content
    .replace(VIDEO_TAG, (_tag, src: string) =>
      slot({ kind: "video", src: src.replaceAll("&amp;", "&") }),
    )
    .replace(MARKDOWN_IMAGE, (image, alt: string, src: string) => repoImage(image, src, alt))
    .replace(HTML_IMAGE, (tag) =>
      repoImage(tag, attribute(tag, "src"), attribute(tag, "alt") ?? ""),
    );
  return { markdown, media };
};

type RepoImageState = { kind: "ready"; url: string } | { kind: "error"; message: string };

const RepoImage = ({ file, alt }: { file: RepoFile; alt: string }) => {
  const threadId = useRepoImageThread();
  const rpc = useRpc<typeof rpcContract>();
  const { owner, repo, sha, path } = file;
  const request = useMemo(
    () => ({ args: { owner, path, repo, sha, threadId }, rpc }),
    [rpc, threadId, owner, repo, sha, path],
  );
  const [result, setResult] = useState<{
    request: typeof request;
    state: RepoImageState;
  } | null>(null);
  const state = result?.request === request ? result.state : null;
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    const publish = (state: RepoImageState) => setResult({ request, state });
    const readImage = async function readImage() {
      let image: Awaited<ReturnType<typeof imageBlobResult>>;
      try {
        image = await imageBlobResult(await request.rpc.call("getPrBodyImage", request.args));
      } catch (error) {
        if (live) {
          publish({
            kind: "error",
            message: error instanceof Error ? error.message : "Could not load image",
          });
        }
        return;
      }
      if (!live) {
        return;
      }
      if (image.kind === "ready") {
        url = URL.createObjectURL(image.blob);
        publish({ kind: "ready", url });
      } else {
        publish({
          kind: "error",
          message: image.kind === "error" ? image.message : "Image not found",
        });
      }
    };
    void readImage();
    return () => {
      live = false;
      if (url !== null) {
        URL.revokeObjectURL(url);
      }
    };
  }, [request]);
  return state?.kind === "ready" ? (
    <img src={state.url} alt={alt} className="max-w-full" />
  ) : (
    <span
      className="text-muted-foreground"
      title={state?.kind === "error" ? state.message : undefined}
    >
      {alt}
    </span>
  );
};

const sameSlots = function sameSlots(
  a: readonly HTMLElement[],
  b: readonly HTMLElement[],
): boolean {
  return a.length === b.length && a.every((slot, index) => slot === b[index]);
};

// BB's Markdown rebuilds its <video> component whenever a host context changes, which remounts
// the element and restarts the video. Portaling our own <video> into a plain span keeps it alive.
// Repo images take the same route because BB's sanitizer strips the blob: URLs they load into.
export const PrMarkdown = ({ content, className }: { content: string; className: string }) => {
  const { markdown, media } = useMemo(() => withMediaSlots(content), [content]);
  const root = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<readonly HTMLElement[]>([]);
  useLayoutEffect(() => {
    const element = root.current;
    if (element === null) {
      return;
    }
    const sync = () => {
      const found: HTMLElement[] = [];
      element.querySelectorAll<HTMLElement>(`span[id^="${RENDERED_SLOT_ID}"]`).forEach((slot) => {
        found.push(slot);
      });
      setSlots((current) => (sameSlots(current, found) ? current : found));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(element, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={root} className={className}>
      <Markdown content={markdown} />
      {slots.map((slot) => {
        const item = media[Number(slot.id.slice(RENDERED_SLOT_ID.length))];
        if (item === undefined) {
          return null;
        }
        if (item.kind === "image") {
          return createPortal(<RepoImage file={item.file} alt={item.alt} />, slot, slot.id);
        }
        return createPortal(
          <video
            src={item.src}
            controls
            playsInline
            preload="metadata"
            className="my-2 max-h-[max(384px,50vh)] max-w-full"
          />,
          slot,
          slot.id,
        );
      })}
    </div>
  );
};
