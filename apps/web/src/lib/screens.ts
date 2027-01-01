import { createElement, lazy, useEffect, useState, type ComponentType } from "react";
import { Compass, type LucideIcon } from "lucide-react";
import { t, type PublicUser } from "@nibloft/shared";
import type { PRODUCT_MANAGEMENT } from "@nibloft/shared/trackers";
import { featureOn, featureOnAnywhere } from "./features";
import { moduleOn } from "./modules";

/** A part of the app's code that is loaded when it is needed, or ahead (`preload`). */
export function code<M>(load: () => Promise<M>) {
  let loaded: M | undefined;
  let loading: Promise<M> | undefined;
  const get = () =>
    (loading ??= load().then(
      (module) => (loaded = module),
      (error: unknown) => {
        // The next attempt asks for the file again.
        loading = undefined;
        throw error;
      },
    ));
  return {
    get,
    loaded: () => loaded,
    /** Never fails: a file that can't be loaded is reported when a screen in it is opened (ChunkErrorBoundary). */
    preload: () =>
      get().then(
        () => {},
        () => {},
      ),
  };
}

/**
 * A screen in such a part. Unlike with React's lazy() alone, one already loaded is drawn at once: lazy() always shows
 * the loading state first, if only for an instant.
 */
export function screen<M, P extends object>(part: ReturnType<typeof code<M>>, pick: (module: M) => ComponentType<P>): ComponentType<P> {
  const waiting = () =>
    lazy(() =>
      part.get().then(
        (module) => ({ default: pick(module) }),
        (error: unknown) => {
          // Opened again later, it is asked for again. Not at once: React draws the screen again to report the failure.
          setTimeout(() => (Waiting = waiting()), 1_000);
          throw error;
        },
      ),
    ) as unknown as ComponentType<P>;
  let Waiting = waiting();
  return function Screen(props: P) {
    // Kept as long as the screen is shown: another component in its place would start it afresh.
    const [Shown] = useState<ComponentType<P>>(() => {
      const module = part.loaded();
      return module ? pick(module) : Waiting;
    });
    return createElement(Shown, props);
  };
}

/**
 * What is in such a part, once it is there. For something that shows its own loading state: one shown by Suspense stays
 * for 300 ms, even when the code comes the next moment. A file that can't be loaded is reported as with a screen.
 */
export function useCode<M>(part: ReturnType<typeof code<M>>): M | undefined {
  const [module, setModule] = useState(part.loaded);
  const [failure, setFailure] = useState<{ error: unknown }>();
  useEffect(() => {
    if (part.loaded()) return setModule(part.loaded);
    let open = true;
    part.get().then(
      () => open && setModule(part.loaded),
      (error: unknown) => open && setFailure({ error }),
    );
    return () => void (open = false);
  }, [part]);
  if (failure) throw failure.error;
  return module;
}

// The pages for signed-out people aren't here: they are small enough to come with the app itself (App.tsx).
const publicPage = code(() => import("../pages/PublicPage"));
const places = code(() => import("../places"));
const account = code(() => import("../pages/AccountPage"));
const graph = code(() => import("../pages/GraphPage"));
/** The inbox, and what opens under the bell of a page (notices/WatchButton.tsx). */
export const inbox = code(() => import("../inbox"));
/** "/item/WEB-12": only for who follows such an address, and it needs the server anyway. Not loaded ahead. */
const item = code(() => import("../pages/ItemPage"));
/** A part of the import settings, apart because its module can be off. Drawn by components/LazyPart.tsx, not a screen. */
export const notionImport = code(() => import("../components/NotionImport"));
/** The section "Activity" of an item (components/Activity.tsx): with it on the screen, not with the page. */
export const activityList = code(() => import("../components/ActivityList"));
/** The same for its section "Files" (components/Files.tsx). */
export const filesList = code(() => import("../components/FilesList"));
/** What an owner can switch on in the settings of a space, if this server has any of it. */
export const spaceFeatures = code(() => import("../components/SpaceFeatures"));
/** Drawn by components/LateDialogs.tsx, not as screens: one that isn't there yet must not hide what is open. */
export const dialogs = code(() => import("../dialogs"));
const admin = code(() => Promise.all([import("../pages/AdminPage"), import("../pages/SetupAssistant")]));

export const PublicPage = screen(publicPage, (m) => m.PublicPage);
export const AppShell = screen(places, (m) => m.AppShell);
/** While one of the others loads. It is there as soon as the frame is. */
export const PageSkeleton = screen(places, (m) => m.PageSkeleton);
export const HomePage = screen(places, (m) => m.HomePage);
export const GuestHomePage = screen(places, (m) => m.GuestHomePage);
export const PagePage = screen(places, (m) => m.PagePage);
export const FilePage = screen(places, (m) => m.FilePage);
export const WorkspacePage = screen(places, (m) => m.WorkspacePage);
export const UnavailablePage = screen(places, (m) => m.UnavailablePage);
export const TrashPage = screen(places, (m) => m.TrashPage);
export const LibraryPage = screen(places, (m) => m.LibraryPage);
export const InboxPage = screen(inbox, (m) => m.InboxPage);
export const TasksPage = screen(places, (m) => m.TasksPage);
export const CapturePage = screen(places, (m) => m.CapturePage);
export const AccountPage = screen(account, (m) => m.AccountPage);
export const GraphPage = screen(graph, (m) => m.GraphPage);
export const ItemPage = screen(item, (m) => m.ItemPage);
export const AdminPage = screen(admin, ([m]) => m.AdminPage);
export const SetupAssistantPage = screen(admin, ([, m]) => m.SetupAssistantPage);

/*
 * Places of features (docs/PLUGINS.md, "Places in the web app"). The kinds of places are these, each a list fixed in code:
 * pages here and, below, sections in the page of an item, marks on the cards of a board, groups in the Tasks place and widgets on Home. What a feature
 * has in one of them is drawn, and its code loaded, only where it is on.
 */

/** A place that a feature has in each space where it is on, at /workspace/<id>/<path>. */
export interface FeaturePlace {
  /** The feature's id, as on the server (apps/server/src/space-features.ts). */
  feature: string;
  path: string;
  title: () => string;
  icon: LucideIcon;
  /** Its code, loaded only where the feature is on. */
  part: { loaded: () => unknown; preload: () => Promise<void> };
  Screen: ComponentType<{ workspaceId: string }>;
}

const TRACKERS_IN: typeof PRODUCT_MANAGEMENT = "product_management";
const trackersPage = code(() => import("../trackers/TrackersPage"));

/** The places of all features. They show in the sidebar under their space and in the command palette. */
export const featurePlaces: FeaturePlace[] = [
  {
    feature: TRACKERS_IN,
    path: "trackers",
    title: () => t("trackers.title"),
    icon: Compass,
    part: trackersPage,
    Screen: screen(trackersPage, (m) => m.TrackersPage),
  },
];

/** Something a feature draws inside one of the app's places. */
export interface FeaturePart<P> {
  /** The feature's id, as on the server (apps/server/src/space-features.ts). */
  feature: string;
  /** Which of the feature's, once in its list. For a section, the name by which a page layout asks for it. */
  name: string;
  /** The component itself: `code(() => import("../x/Y").then((m) => m.Y))`. */
  part: ReturnType<typeof code<ComponentType<P>>>;
}
/** What a section of an item's page is drawn with, for whoever can read that page. */
export interface SectionProps {
  pageId: string;
  /** The database the page is a row of. */
  databaseId: string;
  workspaceId: string;
  /** Whether this person may change the page (and it isn't locked). */
  canEdit: boolean;
}
export interface FeatureSection extends FeaturePart<SectionProps> {
  title: () => string;
  /**
   * Whether it is printed. Without this it is left out on paper. It marks what it still loads with `data-print-wait`
   * (lib/print.ts). It is left out on public pages in any case.
   */
  prints?: boolean;
}
/** What a group in Tasks and a widget on Home are drawn with, once for each space where the feature is on. */
export interface SpaceProps {
  workspaceId: string;
  spaceName: string;
}

export const featureSections: FeatureSection[] = [
  {
    feature: TRACKERS_IN,
    name: "progress",
    title: () => t("trackerSetup.progress"),
    prints: true,
    part: code(() => import("../trackers/Progress").then((m) => m.Progress)),
  },
];
/** What a card of a board is drawn with, in databases of spaces where the feature is on. A card without anything of it draws nothing. */
export interface CardProps {
  rowId: string;
  databaseId: string;
}
export const featureCardMarks: FeaturePart<CardProps>[] = [
  { feature: TRACKERS_IN, name: "pull-requests", part: code(() => import("../trackers/PullRequests").then((m) => m.CardPulls)) },
];
/** "Pull request" in "Link item" (database/LinkItem.tsx), where product management is on. */
export const pullRequestForm: FeaturePart<PullFormProps> = {
  feature: TRACKERS_IN,
  name: "link-pull-request",
  part: code(() => import("../trackers/PullRequests").then((m) => m.PullRequestForm)),
};
export interface PullFormProps {
  pageId: string;
  /** Links the page with this address. What it throws is said. */
  onAdd: (url: string) => Promise<unknown>;
  onClose: () => void;
}
export const featureTaskGroups: FeaturePart<SpaceProps>[] = [];
export const featureWidgets: FeaturePart<SpaceProps>[] = [];

/** The place of a feature at this path, and whether the feature is on in the space it names (undefined: not known yet). */
export function featurePlaceAt(path: string) {
  const [, workspaceId, name] = /^\/workspace\/([^/?#]+)\/([^/?#]+)\/?(?:[?#]|$)/i.exec(path) ?? [];
  const place = workspaceId && featurePlaces.find((place) => place.path === name!.toLowerCase());
  return place ? { place, on: featureOn(place.feature, workspaceId) } : undefined;
}

/** The places with code of their own, by the first part of their path (routes.tsx). The others are in places.ts. */
const OWN_CODE = new Map<string, { loaded: () => unknown; preload: () => Promise<void> }>([
  ["account", account],
  ["graph", graph],
  ["reminders", inbox],
  ["admin", admin],
  ["item", item],
]);
const ownCode = (path: string) => {
  const ofFeature = featurePlaceAt(path);
  if (ofFeature) return ofFeature.on ? ofFeature.place.part : undefined;
  return moduleOn(path) ? OWN_CODE.get(path.split(/[/?#]/)[1] ?? "") : undefined;
};

/** Whether the app's frame and the place at this path can be drawn at once. */
export const placeLoaded = (path: string) => [places, ownCode(path)].every((part) => !part || !!part.loaded());

/**
 * Loads the code of a place of the app before it is opened, given its path: "/page/<id>" (a page or a database),
 * "/tasks", "/account"… Search needs no more than the app's frame. Costs nothing once loaded, and never fails. What is
 * off with its module is never loaded, here or below.
 */
export async function preloadPlace(path: string): Promise<void> {
  await Promise.all([places.preload(), ownCode(path)?.preload()]);
}

const idle = () =>
  new Promise<void>((resolve) =>
    typeof requestIdleCallback === "function" ? requestIdleCallback(() => resolve(), { timeout: 2_000 }) : setTimeout(resolve, 200),
  );

/**
 * Loads the rest of what a person can open while the browser has nothing to do, so that opening it doesn't wait and
 * works offline. Not in the first moments, which belong to the page being opened.
 */
export function preloadRest(user: Pick<PublicUser, "role">): () => void {
  const timer = setTimeout(async () => {
    await idle();
    await dialogs.preload();
    for (const [place, part] of OWN_CODE) {
      await idle();
      if (place !== "item" && (place !== "admin" || user.role === "admin") && moduleOn(`/${place}`)) await part.preload();
    }
    for (const { feature, part } of [...featurePlaces, ...featureSections, ...featureCardMarks, pullRequestForm, ...featureTaskGroups, ...featureWidgets]) {
      await idle();
      if (featureOnAnywhere(feature)) await part.preload();
    }
  }, 1_500);
  return () => clearTimeout(timer);
}

/**
 * Loads the app while the sign-in page is on screen and the browser has nothing to do. Not only once someone types: with
 * a saved password, signing in is a single click, and the app would then have to be waited for.
 */
export function preloadApp(): () => void {
  let left = false;
  void idle().then(() => (left ? undefined : places.preload()));
  return () => void (left = true);
}
