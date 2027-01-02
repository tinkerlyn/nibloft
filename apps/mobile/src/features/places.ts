import { lazy, type ComponentType } from "react";
import type { AccountIdentity } from "../connection/types";
import { PRODUCT_MANAGEMENT, type MobileFeatureSpace } from "../reuse/features";
import type { MessageKey } from "../reuse/i18n";
import type { KnownSection } from "../reuse/presentation";
import type { PageFrame } from "../sync/types";
import { isOn, type Features } from "./context";

/**
 * Places of features, as in the browser (apps/web/src/lib/screens.ts, docs/PLUGINS.md): the kinds are these, each a list fixed in
 * code, and nothing of a feature shows elsewhere. Each asks `isOn`, so all of them go with the sync that says the feature is off.
 */

/** What the page of a place is drawn with. */
export type PlaceProps = {
  identity: AccountIdentity;
  space: MobileFeatureSpace;
  owner: boolean;
  /** What this iPad has of the catalog. */
  pages: ReadonlyMap<string, PageFrame>;
  open: (pageId: string) => void;
};
export type FeaturePlace = {
  feature: string;
  /** In the browser it is at /workspace/<space>/<path>. */
  path: string;
  title: MessageKey;
  symbol: string;
  part: ComponentType<PlaceProps>;
};

/** What a section in the page of an item is drawn with. */
export type SectionProps = {
  identity: AccountIdentity;
  pageId: string;
  online: boolean;
  /** They are a member of the page's space, where the feature is on. Else only the server can say whether it is. */
  member: boolean;
  /** What the layout has for when nobody draws the section. */
  unavailable: string;
  /** Tells when this iPad's copy of a database's items changes. */
  onItems?: (databaseId: string, listener: () => void) => () => void;
};
export type FeatureSection = { feature: string; name: string; title: MessageKey; part: ComponentType<SectionProps> };

/** In the sidebar under the name of each space where the feature is on, and in the command palette. */
export const featurePlaces: readonly FeaturePlace[] = [
  {
    feature: PRODUCT_MANAGEMENT,
    path: "trackers",
    title: "trackers.title",
    symbol: "location.north.circle",
    part: lazy(async () => ({ default: (await import("./trackers/TrackersPlace")).TrackersPlace })),
  },
];

/** In the page of an item, where its layout has the section. */
export const featureSections: readonly FeatureSection[] = [
  {
    feature: PRODUCT_MANAGEMENT,
    name: "progress",
    title: "trackerSetup.progress",
    part: lazy(async () => ({ default: (await import("./trackers/Progress")).Progress })),
  },
];

/** What the settings of a feature have in the browser only, said under its switch while it is on. */
export const inBrowser: Partial<Record<string, MessageKey>> = { [PRODUCT_MANAGEMENT]: "mobileFeatures.trackersInBrowser" };

const placeId = (spaceId: string, { path }: FeaturePlace) => `place:${spaceId}/${path}`;

/** The places of a space, each with the id of its row in the sidebar and of its target. */
export const placesIn = (features: Features, spaceId: string) =>
  featurePlaces.filter(({ feature }) => isOn(features, feature, spaceId)).map((place) => ({ ...place, id: placeId(spaceId, place) }));

/** The place that a target names, whether its feature is on or not: a tab can outlive it. */
export function placeAt(id: string) {
  const [, spaceId, path] = /^place:([^/]+)\/([a-z-]+)$/.exec(id) ?? [];
  const place = spaceId && featurePlaces.find((one) => one.path === path);
  return place ? { place, spaceId } : undefined;
}

export type PluginSection = Extract<KnownSection, { kind: "plugin" }>;
export const featureOf = ({ pluginId, name }: PluginSection) => featureSections.find((one) => one.feature === pluginId && one.name === name);
/** On a server that says nothing of features, their sections are left out, as by the versions of the app before they came. */
export const drawsSection = (features: Features, section: PluginSection) => features.supported || !featureOf(section);
