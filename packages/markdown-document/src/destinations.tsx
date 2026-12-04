import { createContext, useContext, useState } from "react";
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import { ImagePresentation } from "./image-preview.js";
import { destination } from "./destination-policy.js";
import type { Destination, DestinationPolicy as NativePolicy } from "./destination-policy.js";
import { RemoteImage } from "./remote-images.js";
import type { RemoteImages } from "./remote-images.js";

export const MAX_DESTINATIONS = 128;
export const MAX_IMAGES = 32;
export const MAX_DESTINATION_URL_LENGTH = 4096;
export type DestinationRequest = Readonly<{ url: string; image: boolean }>;
export const destinationKey = ({ url, image }: DestinationRequest) => JSON.stringify([image, url]);
export type LinkReferences = Readonly<{
  children: ReactNode;
  id?: string;
  title?: string;
  "aria-describedby"?: string;
  "aria-label"?: string;
}>;
export type DestinationGrant =
  | Readonly<{ kind: "rejected"; reason?: string }>
  | Readonly<{ kind: "fragment"; fragment: string }>
  | Readonly<{ kind: "bound-link"; render: (props: LinkReferences) => ReactNode }>
  | Readonly<{ kind: "image"; url: string; source: "remote" | "source" }>;
export type DestinationPolicy =
  | NativePolicy
  | Readonly<{ kind: "local-only" }>
  | Readonly<{
      kind: "delegated";
      resolve: (request: DestinationRequest) => DestinationGrant | undefined;
    }>;
export const denyDestinations: DestinationPolicy = Object.freeze({ kind: "deny" });
export const localDestinations: DestinationPolicy = Object.freeze({ kind: "local-only" });
type DestinationScope = Readonly<{
  policy: DestinationPolicy;
  requests: ReadonlySet<string>;
  resources: RemoteImages | null;
  navigate?: (id: string) => void;
}>;
export const DestinationContext = createContext<DestinationScope>({
  policy: denyDestinations,
  requests: new Set(),
  resources: null,
});

export const HeadingLink = ({
  target,
  children,
  ...props
}: Omit<ComponentProps<"a">, "target"> & { target: string }) => {
  const { navigate } = useContext(DestinationContext);
  const handleActivate = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (event.button < 2) {
      navigate?.(target);
    }
  };
  return (
    <a
      {...props}
      href={`#${target}`}
      data-heading-target={target}
      onClick={handleActivate}
      onAuxClick={handleActivate}
    >
      {children}
    </a>
  );
};

const remoteDestinationAllowed = function remoteDestinationAllowed(url: string, image: boolean) {
  try {
    const parsed = new URL(url);
    return (
      !!parsed.hostname &&
      !parsed.username &&
      !parsed.password &&
      (!image ||
        !/\.(?:[Ss][Vv][Gg]|[Hh][Tt][Mm][Ll]?|[Pp][Dd][Ff]|[Tt][Ii][Ff][Ff]?)$/u.test(
          parsed.pathname,
        ))
    );
  } catch {
    return false;
  }
};

export const checkedDestination = function checkedDestination(
  url: string,
  image: boolean,
): boolean {
  if (
    !url ||
    url.length > MAX_DESTINATION_URL_LENGTH ||
    url.trim() !== url ||
    [...url].some((character) => character <= " " || character === "\u007F" || character === "\\")
  ) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    return false;
  }
  if (
    [...decoded].some(
      (character) => character < " " || character === "\u007F" || character === "\\",
    ) ||
    /[\uD800-\uDFFF]/u.test(decoded) ||
    decoded.includes("%")
  ) {
    return false;
  }
  if (url.startsWith("#")) {
    return !image;
  }
  const remote = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^/?#]+(?:[/?#]|$)/u.test(url);
  if (/^[A-Za-z][A-Za-z\d+.-]*:/u.test(decoded) && !remote) {
    return false;
  }
  if (decoded.startsWith("/") || (!remote && decoded.includes("?"))) {
    return false;
  }
  const path = remote
    ? url
        .replace(/^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^/?#]+/u, "")
        .split(/[?#]/u, 1)
        .join("")
    : url.split("#", 1).join("");
  if (
    /%2f|%5c/iu.test(path) ||
    path
      .split("/")
      .some((part) => part.includes("%") && [".", ".."].includes(decodeURIComponent(part)))
  ) {
    return false;
  }
  return remote ? remoteDestinationAllowed(url, image) : !decodeURIComponent(path).includes(":");
};

const grant = function grant(scope: DestinationScope, url: string, image: boolean) {
  if (
    !checkedDestination(url, image) ||
    scope.policy.kind !== "delegated" ||
    !scope.requests.has(destinationKey({ image, url }))
  ) {
    return;
  }
  return scope.policy.resolve(Object.freeze({ image, url }));
};

const NativeLink = ({
  parsed,
  policy,
  children,
  ...references
}: LinkReferences & {
  parsed: Exclude<Destination, { kind: "fragment" }>;
  policy: NativePolicy;
}) => {
  const [failed, setFailed] = useState(false);
  const open =
    parsed.kind === "external" && policy.kind !== "deny" ? policy.openExternal : undefined;
  const source =
    parsed.kind === "source" && policy.kind === "bound-source" ? policy.activateSource : undefined;
  if ((!open || parsed.kind !== "external") && (!source || parsed.kind !== "source")) {
    return (
      <span {...references} className="mr-inert-link">
        {children}
      </span>
    );
  }
  const activate = async (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (
      parsed.kind === "external" &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
    ) {
      return;
    }
    event.preventDefault();
    try {
      let result;
      if (parsed.kind === "external") {
        result = await open?.(parsed.url);
      }
      if (parsed.kind === "source") {
        result = await source?.(parsed.destination);
      }
      setFailed(!result);
    } catch {
      setFailed(true);
    }
  };
  return (
    <>
      <a
        {...references}
        href={parsed.kind === "external" ? parsed.url : undefined}
        role={parsed.kind === "source" ? "link" : undefined}
        tabIndex={parsed.kind === "source" ? 0 : undefined}
        onClick={activate}
        onAuxClick={parsed.kind === "source" ? activate : undefined}
        onKeyDown={(event) => {
          if (parsed.kind === "source" && event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
      >
        {children}
      </a>
      {failed ? <output>Link could not be opened.</output> : null}
    </>
  );
};

export const DestinationLink = ({
  url,
  fragmentTarget,
  children,
  ...references
}: LinkReferences & {
  url: string;
  fragmentTarget: (fragment: string) => string | null;
}) => {
  const scope = useContext(DestinationContext);
  const { policy } = scope;
  const native = policy.kind === "attachment" || policy.kind === "bound-source" ? policy : null;
  const parsed =
    native &&
    checkedDestination(url, false) &&
    (url.startsWith("#") || scope.requests.has(destinationKey({ image: false, url })))
      ? destination(url, native)
      : null;
  const result = grant(scope, url, false);
  const local = native
    ? parsed?.kind === "fragment"
    : policy.kind !== "deny" && checkedDestination(url, false) && url.startsWith("#");
  const fragment = (() => {
    if (local) {
      if (parsed?.kind === "fragment") {
        return `#${encodeURIComponent(parsed.fragment)}`;
      }
      return url;
    }
    if (result?.kind === "fragment") {
      return result.fragment;
    }
    return "";
  })();
  const target = fragmentTarget(fragment);
  if (target) {
    return (
      <HeadingLink {...references} target={target}>
        {children}
      </HeadingLink>
    );
  }
  if (native) {
    return (
      <NativeLink
        {...references}
        policy={native}
        parsed={parsed?.kind === "fragment" ? { kind: "denied" } : parsed || { kind: "denied" }}
      >
        {children}
      </NativeLink>
    );
  }
  if (result?.kind === "bound-link") {
    return result.render({ ...references, children });
  }
  return (
    <span
      {...references}
      className="mr-inert-link"
      title={result?.kind === "rejected" ? result.reason : undefined}
    >
      {children}
    </span>
  );
};

const LoadedImage = ({
  result,
  alt,
  title,
}: {
  result: Extract<DestinationGrant, { kind: "image" }>;
  alt: string;
  title?: string;
}) => {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="mr-image-placeholder">
        {alt || "Image"}
        <span className="mr-image-error"> Image unavailable. Refresh to retry.</span>
      </span>
    );
  }
  return (
    <ImagePresentation
      key={result.url}
      source={{ kind: "delegated", source: result.source, src: result.url }}
      alt={alt}
      title={title}
      onInlineError={() => setFailed(true)}
    />
  );
};

const grantedImageAllowed = function grantedImageAllowed(
  result: Extract<DestinationGrant, { kind: "image" }>,
  url: string,
) {
  if (
    result.source === "remote" &&
    checkedDestination(result.url, true) &&
    /^[Hh][Tt][Tt][Pp][Ss]?:\/\//u.test(result.url) &&
    /^[Hh][Tt][Tt][Pp][Ss]?:\/\//u.test(url)
  ) {
    const remote = new URL(result.url);
    return (
      remote.href === new URL(url).href &&
      (typeof location === "undefined" || remote.origin !== location.origin)
    );
  }
  return (
    result.source === "source" &&
    !/^[A-Za-z][A-Za-z\d+.-]*:/u.test(url) &&
    !url.startsWith("/") &&
    /^\/(?!\/)[^\s\\#]+$/u.test(result.url) &&
    !/%(?:2f|5c|25)/iu.test(result.url)
  );
};

const hasNativeImagePolicy = function hasNativeImagePolicy(policy: DestinationScope["policy"]) {
  return policy.kind === "attachment" || policy.kind === "bound-source";
};

export const DestinationImage = ({
  url,
  alt = "",
  title,
}: {
  url: string;
  alt?: string;
  title?: string;
}) => {
  const scope = useContext(DestinationContext);
  const { policy, resources } = scope;
  if (hasNativeImagePolicy(policy)) {
    const parsed = url.length <= MAX_DESTINATION_URL_LENGTH ? destination(url, policy) : null;
    const eligible = policy.remoteImages && parsed?.kind === "external";
    const issued = scope.requests.has(destinationKey({ image: true, url }));
    return eligible && resources && issued && parsed?.kind === "external" ? (
      <RemoteImage key={parsed.url} url={parsed.url} alt={alt} resources={resources} />
    ) : (
      <span className="mr-image-placeholder">
        {alt || "Image"}
        {eligible && !issued ? " (image unavailable)" : ""}
      </span>
    );
  }
  const result = grant(scope, url, true);
  return result?.kind === "image" && grantedImageAllowed(result, url) ? (
    <LoadedImage key={result.url} result={result} alt={alt} title={title} />
  ) : (
    <span
      className="mr-image-placeholder"
      title={result?.kind === "rejected" ? result.reason : undefined}
    >
      {alt || "Image"}
    </span>
  );
};
