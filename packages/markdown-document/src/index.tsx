import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { ImagePreviewBoundary } from "./image-preview.js";
import { Outline, useWidePanel } from "./outline.js";
import { RawDocument } from "./raw.js";
import { RemoteImages } from "./remote-images.js";
import { DestinationContext, denyDestinations, destinationKey } from "./destinations.js";
import type { DestinationPolicy } from "./destinations.js";
import type { DocumentModel } from "./model.js";
import type { LineRequest } from "./source-lines.js";

export { createDocumentModel, type DocumentModel, type DocumentHeading } from "./model.js";
export {
  denyDestinations,
  localDestinations,
  type DestinationPolicy,
  type DestinationRequest,
  type DestinationGrant,
  type LinkReferences,
} from "./destinations.js";
export type { SourceDestination } from "./destination-policy.js";
export type { LineRequest } from "./source-lines.js";
export type DocumentView = "preview" | "raw";
export type DocumentNavigation = Readonly<{
  container?: RefObject<HTMLElement | null>;
  reveal: (target: HTMLElement) => void;
}>;
export type MarkdownDocumentProps = Readonly<{
  model: DocumentModel;
  view: DocumentView;
  destinations?: DestinationPolicy;
  outline?: boolean;
  lineRange?: LineRequest;
  annotateSourceLines?: boolean;
  navigation?: DocumentNavigation;
}>;

const allowsOutline = (destinations: DestinationPolicy, outline: boolean, headingCount: number) =>
  outline &&
  headingCount > 0 &&
  destinations.kind !== "deny" &&
  ((destinations.kind !== "attachment" && destinations.kind !== "bound-source") ||
    destinations.localFragments === true);

const outlineMode = (showOutline: boolean, wide: boolean) => {
  if (!showOutline) {
    return "hidden";
  }
  return wide ? "aside" : "inline";
};

export const MarkdownDocument = ({
  model,
  view,
  destinations = denyDestinations,
  outline = false,
  lineRange,
  annotateSourceLines = false,
  navigation,
}: MarkdownDocumentProps) => {
  const root = useRef<HTMLDivElement>(null);
  const wide = useWidePanel(navigation?.container ?? root);
  const imagePermission =
    (destinations.kind === "attachment" || destinations.kind === "bound-source") &&
    destinations.remoteImages === true;
  const [imageScope, setImageScope] = useState(() => ({
    imagePermission,
    model,
    resources: new RemoteImages(),
    view,
  }));
  if (
    imageScope.model !== model ||
    imageScope.imagePermission !== imagePermission ||
    imageScope.view !== view
  ) {
    setImageScope({ imagePermission, model, resources: new RemoteImages(), view });
  }
  const { resources } = imageScope;
  useEffect(() => () => resources.dispose(), [resources]);
  const reveal = useCallback(
    (target: HTMLElement) => {
      if (navigation) {
        navigation.reveal(target);
      } else {
        const container = root.current;
        if (container && /^(?:auto|scroll)$/u.test(getComputedStyle(container).overflowY)) {
          container.scrollTop +=
            target.getBoundingClientRect().top - container.getBoundingClientRect().top;
        }
        target.focus({ preventScroll: true });
      }
    },
    [navigation],
  );
  const navigate = useCallback(
    (id: string) => {
      const target = [
        ...(root.current?.querySelectorAll<HTMLElement>(".mr-prose [id]") ?? []),
      ].find((node) => node.id === id);
      if (target) {
        reveal(target);
      }
    },
    [reveal],
  );
  const scope = useMemo(
    () => ({
      navigate,
      policy: destinations,
      requests: new Set(model.requests.map(destinationKey)),
      resources,
    }),
    [model, destinations, resources, navigate],
  );
  const showOutline = allowsOutline(destinations, outline, model.headings.length);
  return (
    <div ref={root} className="md-document" data-document-namespace={model.namespace}>
      <DestinationContext.Provider value={scope}>
        <ImagePreviewBoundary model={model} policy={destinations} view={view}>
          {view === "raw" ? (
            <RawDocument
              sourceLines={model.sourceLines}
              request={lineRange}
              annotations={annotateSourceLines}
              reveal={reveal}
            />
          ) : (
            <div className="mr-document-layout" data-outline={outlineMode(showOutline, wide)}>
              {showOutline && !wide && <Outline model={model} wide={false} />}
              <article className="mr-prose" aria-label="Markdown preview">
                {model.content}
              </article>
              {showOutline && wide && <Outline model={model} wide />}
            </div>
          )}
        </ImagePreviewBoundary>
      </DestinationContext.Provider>
    </div>
  );
};
