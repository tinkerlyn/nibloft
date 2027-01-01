import { createElement } from "react";
import { t } from "@nibloft/shared";
import { useWorkspaces } from "../lib/queries";
import type { FeaturePart, SpaceProps } from "../lib/screens";
import { PluginBoundary } from "../plugins/PluginBoundary";
import { LoadFailed, usePart } from "./LazyPart";

/**
 * A part of a feature (lib/screens.ts, "Places of features"), once its code is there. One that can't be loaded or drawn
 * says so in its own place, and the page around it stays.
 */
export function FeatureContent<P extends object>({ of, props, waiting = null }: { of: FeaturePart<P>; props: P; waiting?: React.ReactNode }) {
  const { module, failure, trying, retry } = usePart(of.part);
  if (failure) return <LoadFailed failure={failure} trying={trying} onRetry={retry} />;
  if (!module) return waiting;
  return <PluginBoundary resetOn={module} fallback={<FeatureFailed />}>{createElement(module, props)}</PluginBoundary>;
}

/** Small marks of features on one thing of many, such as a card of a board: one that can't be loaded or drawn is left out without a word. */
export function FeatureMarks<P extends object>({ parts, props }: { parts: readonly FeaturePart<P>[]; props: P }) {
  return parts.map((part) => <Mark key={`${part.feature} ${part.name}`} part={part} props={props} />);
}
function Mark<P extends object>({ part: { part }, props }: { part: FeaturePart<P>; props: P }) {
  const { module } = usePart(part);
  if (!module) return null;
  return (
    <PluginBoundary resetOn={module} fallback={null}>
      {createElement(module, props)}
    </PluginBoundary>
  );
}

export function FeatureFailed() {
  return (
    <p role="alert" className="text-sm text-neutral-600 dark:text-neutral-400" data-feature-failed>
      {t("feature.partFailed")}
    </p>
  );
}

/**
 * The parts that features have in a place of the app that isn't of one space (Tasks, Home): each once for every space of
 * the person where its feature is on. `workspaceId`: only that one.
 */
export function SpaceParts({ parts, workspaceId, className }: { parts: readonly FeaturePart<SpaceProps>[]; workspaceId?: string; className?: string }) {
  const spaces = useWorkspaces().data ?? [];
  return parts.flatMap((part) =>
    spaces
      .filter((space) => (!workspaceId || space.id === workspaceId) && space.features?.includes(part.feature))
      .map(({ id, name }) => (
        <section key={`${part.feature} ${part.name} ${id}`} className={className} data-feature-part={`${part.feature}.${part.name}`} data-space={id}>
          <FeatureContent of={part} props={{ workspaceId: id, spaceName: name }} />
        </section>
      )),
  );
}
