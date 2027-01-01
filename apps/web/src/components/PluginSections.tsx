import { createElement } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import type { KnownSection } from "@nibloft/shared/presentation";
import type { RowPage } from "../database/rowPage";
import { api, ApiError } from "../lib/api";
import { usePrinting } from "../lib/print";
import { useWorkspaces } from "../lib/queries";
import { featureSections } from "../lib/screens";
import { PluginBoundary } from "../plugins/PluginBoundary";
import { blockArriving, declaredPageSection, pageSection, useAppPluginsVersion, type PluginPageSection } from "../plugins/registry";
import { FeatureContent, FeatureFailed } from "./FeatureParts";

export type PluginSection = Extract<KnownSection, { kind: "plugin" }>;

const ofFeature = ({ pluginId, name }: PluginSection) => featureSections.find((section) => section.feature === pluginId && section.name === name);

/** Whether a section has something for the paper: only where whoever draws it says so. */
export const pluginPrints = (section: PluginSection) => !!(ofFeature(section) ?? declaredPageSection(section.pluginId, section.name))?.prints;

/**
 * Whether a feature is on for a page. The members of its space are told by the list of spaces. Somebody with the page alone
 * asks for this page, and hears nothing else of the space. Undefined: not known yet.
 */
function useOnForPage(feature: string | undefined, pageId: string, workspaceId: string): boolean | undefined {
  const spaces = useWorkspaces();
  const member = spaces.data?.find((space) => space.id === workspaceId);
  const asked = useQuery({
    queryKey: ["feature-page", feature, pageId],
    queryFn: () =>
      api(`/features/${feature}/on/${pageId}`).then(
        () => true,
        (error: unknown) => {
          // Not an error to keep: a feature switched off has to take away what an earlier answer showed.
          if (error instanceof ApiError && error.status === 404) return false;
          throw error;
        },
      ),
    enabled: !!feature && !spaces.isLoading && !member,
    retry: false,
  });
  if (spaces.isLoading) return undefined;
  if (member) return !!member.features?.includes(feature ?? "");
  return asked.data ?? (asked.isError ? false : undefined);
}

interface Props {
  row: RowPage;
  workspaceId: string;
  canEdit: boolean;
}

/** The sections of an item's page that a feature or a plugin draws. */
export function PluginSections({ sections, ...props }: Props & { sections: readonly KnownSection[] }) {
  return sections.map((section) => section.kind === "plugin" && <PluginSlot key={section.id} section={section} {...props} />);
}

/** The heading a plugin gives its section. It is the plugin's code: asked only where the section is drawn, and it can fail. */
function titleOf(section: PluginPageSection): string | undefined {
  try {
    // On the object, so that one written as a method keeps its `this`.
    const text: unknown = section.title?.();
    return typeof text === "string" ? text : undefined;
  } catch (error) {
    console.warn("A plugin could not name its section", error);
  }
}

/**
 * One of them. Where nobody draws it (the feature or the plugin is off, not allowed or not there), its title and the
 * sentence the layout has for that stand in its place, on the screen only.
 */
function PluginSlot({ section, row, workspaceId, canEdit }: Props & { section: PluginSection }) {
  useAppPluginsVersion();
  const printing = usePrinting();
  const feature = ofFeature(section);
  const on = useOnForPage(feature?.feature, row.rowId, workspaceId);
  const plugin = feature ? undefined : pageSection(section.pluginId, section.name, workspaceId, row.rowId);
  const drawn = feature ? on : !!plugin;
  // Nothing says "not available" while the answer, or the plugin's code, is still on its way.
  if (feature ? on === undefined : !plugin && blockArriving(section.pluginId, workspaceId, row.rowId)) return null;

  const name = section.title || (feature ? feature.title() : plugin && titleOf(plugin)) || section.pluginId;
  const onPaper = drawn && !!(feature ?? plugin)?.prints;
  const inSection = { pageId: row.rowId, databaseId: row.databaseId, workspaceId, canEdit };
  return (
    <section
      aria-label={name}
      className={`mt-4 text-sm ${onPaper ? "" : "print:hidden"}`}
      data-plugin-section={section.pluginId}
      // The page isn't rearranged while somebody edits in it.
      {...row.watch(`plugin ${section.id}`, false)}
    >
      <h2 className="font-medium">{name}</h2>
      {!drawn ? (
        <p className="text-neutral-500">{section.fallback || t("arrange.pluginOff", { name })}</p>
      ) : feature ? (
        <FeatureContent of={feature} props={inSection} waiting={printing && feature.prints ? <div data-print-wait /> : null} />
      ) : (
        <PluginBoundary resetOn={plugin} fallback={<FeatureFailed />}>
          {createElement(plugin!.Section, inSection)}
        </PluginBoundary>
      )}
    </section>
  );
}
