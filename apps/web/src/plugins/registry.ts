import * as React from "react";
import { createRoot } from "react-dom/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { currentLocale, t, type ClientPluginInfo, type Locale, type PluginFormulaFunction } from "@nibloft/shared";
import { apiIfChanged, ApiError, beginApiOperation } from "../lib/api";
import {
  acceptPluginList, personalPluginRefusal, pluginPolicy, pluginPolicySession, refreshWorkspacePluginDecision, subscribeClientPolicy,
  waitForAccountPolicy, workspacePluginDecision, workspacePluginRefusal, workspacePluginVersion,
} from "../lib/client-policy";
import { keepPlugins, readKeptPlugins, type PluginList } from "../lib/kept-plugins";
import { setModulesOff } from "../lib/modules";
import { canUseOfflineOwner } from "../lib/offline";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { authorizedPageWorkspace, hasPageAccessLoss, subscribeAuthorization, subscribeAuthorizationFence, subscribeResourceLoss, workspaceAuthorization } from "../lib/offline-authorization";
import type { SelectionPanel } from "../editor/selectionPanel";
import type { JSONContent } from "@tiptap/core";
import { Button, Modal } from "../components/ui";
import type { UploadedFile } from "../editor/upload";
import type { Action } from "../lib/actions";
import { getFocusedPanePath, navigateFocusedPane, subscribeToPanePath } from "../lib/panes";
import { getSessionUser, useSession } from "../lib/session";
import { currentPage, useCurrentPage } from "./currentPage";
import { captureContentAccess } from "../lib/content-access";
import { readPluginResourceWorkspace } from "./resourceScope";
import type { Embed, EmbedProvider } from "./embeds";
import { timerDestinationAccess, timerRecovery, timerRecoveryScope, verifyTimerDestination, type TimerDestination } from "./timerAccess";

/** What a plugin block's component receives. */
export interface PluginBlockProps {
  /** The block's data, as last saved. */
  data: Record<string, unknown>;
  /** Saves new data for the block (it is stored in the page and shared live with other editors). */
  setData: (data: Record<string, unknown>) => void;
  /** False for readers and on public pages. */
  editable: boolean;
  /** The page the block is in; null on public pages (whose readers may not be signed in). */
  pageId: string | null;
  /** How to show an address in a frame, from the embed providers of the plugins that are on (and allowed) here; null when none knows it. */
  findEmbed: (url: string) => Embed | null;
}

/** What the cell of a plugin's column type receives. */
export interface PluginPropertyCellProps {
  /** The text the cell keeps (the plugin decides what it holds: a number, JSON…), or null when empty. */
  value: string | null;
  /** Saves a new value (null empties the cell). */
  setValue: (value: string | null) => void;
  /** False for readers and on public pages. */
  editable: boolean;
  /** "table": a compact cell, one line high. "panel": the properties of an opened row, or a card. */
  variant: "table" | "panel";
}

export interface PluginFileCellContext {
  databaseId: string;
  rowId: string;
  propertyId: string;
  multiple: boolean;
  signal: AbortSignal;
}

/** Somewhere else files can come from (a cloud drive…). */
export interface PluginFileSource {
  /** Shown as "From <label>" and as a "/" command. */
  label: string;
  /** An emoji. */
  icon?: string;
  /** Extra words that find it in the "/" menu. */
  keywords?: string;
  /** Lets the user pick files and attaches copies of them to the page; resolves with nothing when cancelled. */
  pick: (ctx: { pageId: string; multiple: boolean }) => Promise<UploadedFile[] | undefined | null>;
  /** Optional Files-cell picker. Return raw files so Nibloft can stage and commit them to this cell. */
  pickForCell?: (ctx: PluginFileCellContext) => Promise<File[] | undefined | null>;
}

/** What an entry of the selection menu receives when it is chosen. */
export interface SelectionActionContext {
  /** The selected passage, as plain text (blocks separated by a blank line). */
  text: string;
  /** The page being edited. */
  pageId: string;
  /**
   * Shows a panel in the page, right under the passage (which stays highlighted), and draws `render`'s result in it.
   * The panel puts its result in the page with `replace`, `insertAfter` or `insertBelow` (plain text, or editor blocks
   * as JSON), or goes away with `close`; Escape closes it too.
   */
  showPanel: (render: (panel: SelectionPanel) => React.ReactNode) => SelectionPanel;
}

/** Entries a plugin adds to the menu shown on a selection, for people who may edit the page. */
export interface PluginSelectionMenu {
  /** Name of the menu button. */
  label: string;
  /** An emoji. */
  icon?: string;
  /** A line under the entries (to say where the text goes…), read each time the menu opens. */
  note?: () => string | null | undefined;
  /** Hides the menu while it returns false (the plugin isn't set up…). */
  visible?: () => boolean;
  actions: { id: string; label: string; icon?: string; run: (ctx: SelectionActionContext) => unknown }[];
}

/** What a plugin's page panel receives. */
export interface PagePanelContext {
  /** The page open. */
  pageId: string;
  /** Its title, and its text as plain text (blocks separated by a blank line), as they are now. */
  title: () => string;
  text: () => string;
  /** False when the person may only read the page. */
  canEdit: boolean;
  /** Puts content in the page below the cursor, or at its end (plain text, or editor blocks as JSON). */
  insert: (content: string | JSONContent[]) => void;
  /** Closes the panel. */
  close: () => void;
}

/** A round button at the bottom right of pages, which opens a panel beside the page (a chat…). */
export interface PluginPagePanel {
  label: string;
  /** An emoji. */
  icon?: string;
  /** Hides the button while it returns false. */
  visible?: () => boolean;
  render: (ctx: PagePanelContext) => React.ReactNode;
}

export interface PluginSidebarItem {
  label: string;
  icon: string;
  onClick: () => void;
  Badge?: React.ComponentType<Record<string, never>>;
  visible?: () => boolean;
}

export interface PluginCommand {
  id: string;
  title: () => string;
  keywords?: () => string;
  shortcut?: string;
  when?: () => boolean;
  run: () => unknown;
}

export interface PluginAccountSection {
  label: string;
  icon: string;
  render: () => React.ReactNode;
}

export interface PluginPageInfo {
  id: string;
  title: string;
  icon: string | null;
  kind: "page" | "database" | "row";
  workspaceId: string;
  databaseId: string | null;
}

/** What the component of a plugin's section in the page of an item receives. */
export interface PluginPageSectionProps {
  pageId: string;
  /** The database the page is a row of. */
  databaseId: string;
  workspaceId: string;
  /** False when the person may only read the page, or it is locked. */
  canEdit: boolean;
}

/** A section that a page layout can put in the page of an item. */
export interface PluginPageSection {
  Section: React.ComponentType<PluginPageSectionProps>;
  /** Its heading where the layout gives it none. */
  title?: () => string;
  /** Whether it is printed. Without this it is left out on paper. Public pages never have it. */
  prints?: boolean;
}

/** The object given to a plugin's browser code: `export function activate(nibloft) { … }`. */
export interface ClientPluginApi {
  id: string;
  /** The app's React: plugins must use this one, not bundle their own. */
  React: typeof React;
  /** Calls one of the plugin's server routes: api("/preview?url=…"). */
  api: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  /**
   * Calls one of the plugin's server routes and hands over the answer as it arrives (for a route that returns
   * `nibloft.stream(…)`): read `response.body`. Throws, like `api`, when the route answers with an error.
   */
  fetch: (path: string, init?: PluginFetchOptions) => Promise<Response>;
  /** Adds entries to the menu shown on a selection (one menu per plugin: a second call replaces the first). */
  registerSelectionMenu: (menu: PluginSelectionMenu) => void;
  /** Adds a round button at the bottom right of pages, opening a panel beside the page (one per plugin). */
  registerPagePanel: (panel: PluginPagePanel) => void;
  /** One widget, sidebar item and account section per plugin. Another registration replaces the first. */
  registerAppWidget: (component: React.ComponentType<Record<string, never>>) => void;
  registerSidebarItem: (item: PluginSidebarItem) => void;
  registerAccountSection: (section: PluginAccountSection) => void;
  /** Replaces the plugin's commands in the palette. */
  registerCommands: (commands: PluginCommand[]) => void;
  /** Opens an app path in the focused pane. */
  navigate: (path: string) => void;
  currentPage: () => PluginPageInfo | null;
  useCurrentPage: () => PluginPageInfo | null;
  user: () => { id: string; name: string; role: string } | null;
  /** Changes when the signed-in plugin session or its access changes. */
  accountSession: () => object | undefined;
  waitForAccountPolicy: () => Promise<void>;
  timerDrafts?: {
    destination: (databaseId: string, workspaceId: string | undefined, signal: AbortSignal) => Promise<TimerDestination>;
    mayUse: (destination: TimerDestination) => boolean;
    accessLost: (destination: TimerDestination) => boolean;
    scope: typeof timerRecoveryScope;
    recovery: typeof timerRecovery;
    subscribe: (listener: () => void) => () => void;
  };
  onLive: (handler: (data: unknown) => void) => () => void;
  /** Renders a block declared in the manifest. */
  registerBlock: (blockId: string, component: React.ComponentType<PluginBlockProps>) => void;
  /** A section that page layouts can ask for by the plugin's id and this name (letters, digits and "_"). */
  registerPageSection: (name: string, section: PluginPageSection) => void;
  /** Draws and edits the cells of a column type declared in the manifest. */
  registerPropertyType: (typeId: string, spec: { Cell: React.ComponentType<PluginPropertyCellProps> }) => void;
  /** Language of the interface ("en", "fr"…). The page reloads when it changes. */
  locale: Locale;
  /** Adds a place to pick files from. */
  registerFileSource: (source: PluginFileSource) => void;
  /** Pieces of the app's interface, so that plugins look like the rest of Nibloft. */
  ui: {
    /** A dialog box: { title, onClose, wide, children }. */
    Modal: typeof Modal;
    /** A button: { variant: "primary" | "ghost" | "danger", ...button props }. */
    Button: typeof Button;
    /** Shows what `render` draws above the page, until it calls `close(value)`; resolves with that value. */
    showDialog: <T>(render: (close: (value?: T) => void) => React.ReactNode, signal?: AbortSignal) => Promise<T | undefined>;
  };
}

/** Draws a dialog in a root of its own, outside the page's content (whose styles it must not inherit). */
function showDialog<T>(render: (close: (value?: T) => void) => React.ReactNode, signal: AbortSignal | undefined, access: () => boolean): Promise<T | undefined> {
  if (signal?.aborted || !access()) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const host = document.createElement("div");
    host.className = "nt-plugin-dialog";
    document.body.appendChild(host);
    const root = createRoot(host);
    let closed = false;
    let fenced = false;
    const close = (value?: T) => {
      if (closed) return;
      closed = true;
      stop();
      stopNavigation();
      stopPlugins();
      stopSession();
      signal?.removeEventListener("abort", fence);
      root.unmount();
      host.remove();
      resolve(fenced || !access() ? undefined : value);
    };
    const fence = () => {
      // Plugin pickers have their own root outside the app's authorization-keyed routes.
      fenced = true;
      host.hidden = true;
      queueMicrotask(() => close());
    };
    const stop = subscribeAuthorizationFence(fence);
    const check = () => { if (!access()) fence(); };
    const stopPlugins = subscribeToAppPlugins(check);
    const stopSession = subscribeToSessionChange(check);
    const path = getFocusedPanePath();
    const stopNavigation = subscribeToPanePath(() => {
      if (path !== getFocusedPanePath()) fence();
    });
    signal?.addEventListener("abort", fence, { once: true });
    root.render(React.createElement(React.Fragment, null, render(close)));
  });
}

const renderers = new Map<string, React.ComponentType<PluginBlockProps>>();
const loaded = new Map<string, Promise<void>>();
/** The formula functions of plugins, by their name in small letters. */
const formulas = new Map<string, PluginFormulaFunction & { pluginId: string }>();
/** Plugins whose browser code is on its way. */
const arriving = new Set<string>();
/** Where the policy of a space last let a plugin draw: see KeptPlugins. */
const drawnIn = new Set<string>();
const enabled = new Set<string>();
const enabledVersions = new Map<string, object>();
let catalogueAccount: string | undefined;
let catalogueSession: ReturnType<typeof pluginPolicySession>;
let catalogueGeneration = 0;
const sources = new Map<string, PluginFileSource>();
const embeds = new Map<string, EmbedProvider[]>();
const cells = new Map<string, React.ComponentType<PluginPropertyCellProps>>();
const pageSections = new Map<string, PluginPageSection>();
const selectionMenuList = new Map<string, PluginSelectionMenu>();
const pagePanelList = new Map<string, PluginPagePanel>();
const widgets = new Map<string, React.ComponentType<Record<string, never>>>();
const sidebarItems = new Map<string, PluginSidebarItem>();
const commandLists = new Map<string, PluginCommand[]>();
const accountSections = new Map<string, PluginAccountSection>();
const liveHandlers = new Map<string, Set<(data: unknown) => void>>();
let pickerAccess: (() => boolean) | undefined;

function openScopedPicker<T>(access: () => boolean, open: () => T): T {
  const previous = pickerAccess;
  pickerAccess = access;
  try {
    return open();
  } finally {
    pickerAccess = previous;
  }
}

let revision = 0;
const appListeners = new Set<() => void>();
function appPluginsChanged() {
  revision++;
  appListeners.forEach((listener) => listener());
}
subscribeClientPolicy(appPluginsChanged);
subscribeAuthorizationFence(appPluginsChanged);
subscribeResourceLoss(appPluginsChanged);

function pluginAvailable(id: string) {
  const policy = pluginPolicy();
  return !policy?.denied && catalogueSession === pluginPolicySession() && catalogueAccount === policy?.accountId && getSessionUser()?.id === policy?.accountId && enabled.has(id);
}

export function subscribeToAppPlugins(listener: () => void) {
  appListeners.add(listener);
  return () => appListeners.delete(listener);
}

const reaches = (id: string, workspaceId?: string | null, pageId?: string): workspaceId is string =>
  !!workspaceId && pluginAvailable(id) &&
    (!pageId || (!hasPageAccessLoss(pageId) && (authorizedPageWorkspace(pageId) ?? workspaceId) === workspaceId));

export function pluginAvailableInWorkspace(id: string, workspaceId?: string | null, pageId?: string) {
  return reaches(id, workspaceId, pageId) && workspacePluginDecision(workspaceId, id) === "allowed";
}

export function capturePluginAccess(id: string, workspaceId?: string | null, pageId?: string) {
  const policy = pluginPolicy();
  const version = workspaceId ? workspacePluginVersion(workspaceId) : undefined;
  const enabledVersion = enabledVersions.get(id);
  const content = captureContentAccess(pageId, workspaceId ?? undefined);
  const current = () => policy === pluginPolicy() && enabledVersion === enabledVersions.get(id) && (
    workspaceId === undefined
      ? pluginAvailable(id)
      : !!workspaceId && content() && version === workspacePluginVersion(workspaceId) && pluginAvailableInWorkspace(id, workspaceId, pageId)
  );
  return current() ? current : () => false;
}

/**
 * The formula functions plugins add, for the formula editor (database/PropertyMenu.tsx), the only place of the app that
 * reads formulas: the server computes them. What reads them isn't imported here, so that the app doesn't start with it.
 */
export const pluginFormulas = (): readonly (PluginFormulaFunction & { pluginId: string })[] => [...formulas.values()];

/** Updates the app when contributions arrive, are replaced, or are turned off. */
export const useAppPluginsVersion = () => React.useSyncExternalStore(subscribeToAppPlugins, () => revision);
export const appWidgets = () => [...widgets].filter(([id]) => pluginAvailable(id));
export const pluginSidebarItems = () => [...sidebarItems].filter(([id]) => pluginAvailable(id));
export const pluginAccountSections = () => [...accountSections].filter(([id]) => pluginAvailable(id));

export function pluginActions(): Action[] {
  const actions: Action[] = [];
  for (const [id, commands] of commandLists) {
    if (!pluginAvailable(id)) continue;
    const policy = pluginPolicy();
    for (const command of commands) {
      try {
        if (command.when && !command.when()) continue;
        const title = command.title();
        const keywords = command.keywords?.() ?? "";
        actions.push({
          id: `plugin:${id}:${command.id}`,
          title: () => title,
          keywords: () => keywords,
          shortcut: command.shortcut,
          section: "go",
          run: async () => {
            if (pluginPolicy() === policy && pluginAvailable(id)) await command.run();
          },
        });
      } catch (error) {
        console.warn(`Plugin ${id}: could not read command ${command.id}`, error);
      }
    }
  }
  return actions;
}

export function dispatchPluginLive(pluginId: string, data: unknown) {
  if (!pluginAvailable(pluginId)) return;
  const report = (error: unknown) => console.warn(`Plugin ${pluginId}: could not handle a live message`, error);
  for (const handler of [...(liveHandlers.get(pluginId) ?? [])]) {
    try {
      void Promise.resolve(handler(data)).catch(report);
    } catch (error) {
      report(error);
    }
  }
}

/** Page panels of enabled plugins, those that want to be shown now. */
export const pagePanels = (workspaceId: string | null, pageId: string) =>
  [...pagePanelList.entries()].filter(([id, p]) => pluginAvailableInWorkspace(id, workspaceId, pageId) && (p.visible?.() ?? true)).map(([id, panel]) => ({ id, panel }));

/** Selection menus of enabled plugins, those that want to be shown now. */
export const selectionMenus = (workspaceId: string | null, pageId: string) =>
  [...selectionMenuList.entries()].filter(([id, m]) => pluginAvailableInWorkspace(id, workspaceId, pageId) && m.actions.length && (m.visible?.() ?? true))
    .map(([id, menu]) => ({ id, menu, current: capturePluginAccess(id, workspaceId, pageId) }));

interface PluginFetchOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** A caller that reconciles conflicting data can read the original 409 response. */
  acceptConflict?: boolean;
}

function pluginOffline() {
  return new ApiError(0, "offline", t("offline.unavailable"));
}

function pluginDenied() {
  return new ApiError(403, "plugins_off", t("policy.pluginsOff"));
}

function checkPluginSession(policy: ReturnType<typeof pluginPolicy>, stamp = sessionStamp()) {
  if (policy !== pluginPolicy() || stamp !== sessionStamp()) {
    throw new DOMException("Plugin session changed", "AbortError");
  }
  if (policy?.denied) throw pluginDenied();
}

async function pluginRequestWorkspace(pluginId: string, path: string, init: PluginFetchOptions): Promise<string | undefined> {
  if (!["timer", "nextcloud", "assistant"].includes(pluginId)) return;
  const body = init.body as { pageId?: unknown; rowId?: unknown; databaseId?: unknown; workspaceId?: unknown; trackerId?: unknown; destination?: TimerDestination } | undefined;
  const timerLog = pluginId === "timer" && (path === "/log/bound" || (path === "/log" && typeof body?.trackerId === "string"));
  if (timerLog) {
    const destination = body?.destination;
    if (!destination || destination.accountId !== pluginPolicy()?.accountId || !destination.databaseId || !destination.workspaceId) {
      throw new ApiError(403, "offline_access_locked", t("offline.unavailable"));
    }
    return destination.workspaceId;
  }
  const timerDatabase = pluginId === "timer" && /^\/(?:databases|context)\/([^/?#]+)/.exec(path);
  const resource = body?.rowId ?? body?.pageId ?? body?.databaseId ?? (timerDatabase ? decodeURIComponent(timerDatabase[1]!) : undefined);
  if (typeof resource === "string") {
    const workspace = authorizedPageWorkspace(resource) ?? await readPluginResourceWorkspace(resource, init.signal);
    if (!workspace) throw pluginOffline();
    return workspace;
  }
  return typeof body?.workspaceId === "string" ? body.workspaceId : undefined;
}

/** A plugin route, its answer handed over as it arrives. */
async function pluginFetch(pluginId: string, path: string, init: PluginFetchOptions = {}): Promise<Response> {
  const policy = pluginPolicy();
  const stamp = sessionStamp();
  checkPluginSession(policy, stamp);
  if (!navigator.onLine) throw pluginOffline();
  const route = `/plugins/${pluginId}${path}`;
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  // These Timer operations touch only personal plugin data. Tracker operations that use a
  // database can also be denied by that workspace's policy.
  const personal = pluginId === "timer" && (path === "/state" || path === "/prefs" || (path === "/trackers" && method === "GET"));
  const workspaceId = personal ? undefined : await pluginRequestWorkspace(pluginId, path, init);
  checkPluginSession(policy, stamp);
  if (pluginId === "timer" && path === "/log/bound" && workspaceId) {
    const { destination } = init.body as { destination: TimerDestination };
    await verifyTimerDestination(destination.accountId, destination.databaseId, workspaceId, init.signal ?? AbortSignal.timeout(8000));
    checkPluginSession(policy, stamp);
  } else if (workspaceId) {
    const decision = await refreshWorkspacePluginDecision(workspaceId, pluginId);
    checkPluginSession(policy, stamp);
    if (pluginId === "timer" && (path === "/log" || path === "/log/bound") && workspaceAuthorization(workspaceId) === "unavailable") {
      throw new ApiError(404, "timer_destination_unavailable", t("error.notFound"));
    }
    if (decision === "denied") throw pluginDenied();
    if (decision !== "allowed") throw pluginOffline();
  }
  init.signal?.throwIfAborted();
  const scopeCurrent = workspaceId ? capturePluginAccess(pluginId, workspaceId) : undefined;
  const workspaceRefusal = workspaceId ? workspacePluginRefusal(workspaceId, pluginId) : undefined;
  const deny = personal ? personalPluginRefusal() : undefined;
  const onError = beginApiOperation(route, method);
  let res: Response;
  try {
    res = await fetch(`/api${route}`, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: init.body === undefined ? {} : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new ApiError(0, "offline", t("offline.unavailable"));
  }
  checkPluginSession(policy, stamp);
  if (res.headers.has("x-nibloft-offline")) throw pluginOffline();
  if (!res.ok && !(init.acceptConflict && res.status === 409)) {
    const data = res.headers.get("content-type")?.includes("application/json") ? await res.json().catch(() => null) : null;
    checkPluginSession(policy, stamp);
    if (res.status === 403 && data?.error === "plugins_off") {
      deny?.();
      workspaceRefusal?.();
    }
    throw onError(res.status, data, res.headers.get("retry-after"));
  }
  // An accepted Timer entry has a durable receipt and needs to be acknowledged in the personal queue.
  if (scopeCurrent && !(pluginId === "timer" && (path === "/log" || path === "/log/bound")) && !scopeCurrent()) {
    void res.body?.cancel().catch(() => {});
    throw new DOMException("Plugin context changed", "AbortError");
  }
  return res;
}

/** Places to pick files from, of enabled plugins. */
export const fileSources = (workspaceId?: string | null, pageId?: string) =>
  [...sources.entries()].flatMap(([id, source]) => {
    const access = capturePluginAccess(id, workspaceId, pageId);
    const current = () => sources.get(id) === source && access();
    if (!current()) return [];
    return [{
      ...source,
      current,
      async pick(ctx: Parameters<PluginFileSource["pick"]>[0]) {
        if (!current()) return [];
        // Existing plugins open the standalone picker synchronously before awaiting the selected files.
        const files = await openScopedPicker(current, () => source.pick(ctx));
        return current() ? files : [];
      },
    }];
  });

/** Only sources with a private Files-cell picker participate in cell uploads. */
export const fileCellSources = (workspaceId?: string | null, databaseId?: string) =>
  [...sources.entries()].flatMap(([id, source]) => {
    const pick = source.pickForCell;
    const access = capturePluginAccess(id, workspaceId, databaseId);
    const current = () => sources.get(id) === source && access();
    if (typeof pick !== "function" || !current()) return [];
    return [
      {
        id,
        label: source.label,
        icon: source.icon,
        async pick(ctx: PluginFileCellContext) {
          if (ctx.signal.aborted || !current()) return [];
          const controller = new AbortController();
          const signal = AbortSignal.any([ctx.signal, controller.signal]);
          const fence = () => {
            if (!current()) controller.abort();
          };
          const stop = [subscribeToAppPlugins(fence), subscribeToSessionChange(fence)];
          let cancel!: () => void;
          const cancelled = new Promise<undefined>((resolve) => {
            cancel = () => resolve(undefined);
            signal.addEventListener("abort", cancel, { once: true });
          });
          try {
            const files = await Promise.race([openScopedPicker(current, () => pick.call(source, { ...ctx, signal })), cancelled]);
            if (signal.aborted || !current() || files == null) return [];
            if (!Array.isArray(files) || !files.every((file) => file instanceof File)) throw new ApiError(502, "internal", t("error.internal"));
            return files;
          } catch (error) {
            if (signal.aborted || !current()) return [];
            throw error;
          } finally {
            signal.removeEventListener("abort", cancel);
            stop.forEach((unsubscribe) => unsubscribe());
          }
        },
      },
    ];
  });

/**
 * Whether a plugin draws content here. `undefined` is a public page: visitors have no space whose policy could be read,
 * so the plugin only has to be on. `null` is a space that isn't known (yet): refused. While the policy of the space can't
 * be asked for, offline for example, what it last said counts. Only for what is shown: everything a plugin does goes by
 * `pluginAvailableInWorkspace`.
 */
function drawsIn(pluginId: string, workspaceId: string | null | undefined, resourceId?: string) {
  if (workspaceId === undefined) return pluginAvailable(pluginId);
  if (!reaches(pluginId, workspaceId, resourceId)) return false;
  const place = `${workspaceId}:${pluginId}`;
  const decision = workspacePluginDecision(workspaceId, pluginId);
  if (decision === "unknown") return drawnIn.has(place) && workspaceAuthorization(workspaceId) !== "locked";
  const allowed = decision === "allowed";
  if (allowed !== drawnIn.has(place)) {
    if (allowed) drawnIn.add(place);
    else drawnIn.delete(place);
    const kept = readKept();
    if (kept) keepPlugins(pluginPolicy()!.accountId, { ...kept, drawnIn: [...drawnIn] });
  }
  return allowed;
}

/** The cell component of a plugin's column type, when the plugin is on. */
export const propertyCell = (pluginId: string, typeId: string, workspaceId: string | null | undefined, databaseId?: string) =>
  drawsIn(pluginId, workspaceId, databaseId) ? cells.get(`${pluginId}.${typeId}`) : undefined;

export const blockRenderer = (pluginId: string, blockId: string, workspaceId: string | null | undefined, pageId?: string) =>
  drawsIn(pluginId, workspaceId, pageId) ? renderers.get(`${pluginId}.${blockId}`) : undefined;

/** Whether a block will be drawn as soon as its plugin's code is there. */
export const blockArriving = (pluginId: string, workspaceId: string | null | undefined, pageId?: string) =>
  arriving.has(pluginId) && drawsIn(pluginId, workspaceId, pageId);

/** A plugin's section of an item's page, when the plugin is on. */
export const pageSection = (pluginId: string, name: string, workspaceId: string | null | undefined, pageId?: string) =>
  drawsIn(pluginId, workspaceId, pageId) ? pageSections.get(`${pluginId}.${name}`) : undefined;

/** The same as its plugin declared it, also where it isn't drawn: for whether it is printed. Calls nothing of the plugin's. */
export const declaredPageSection = (pluginId: string, name: string) => pageSections.get(`${pluginId}.${name}`);

/** Embed providers declared by the plugins that are on and allowed in this space. */
export const embedProviders = (workspaceId: string | null, pageId?: string) =>
  [...embeds].flatMap(([pluginId, list]) => (pluginAvailableInWorkspace(pluginId, workspaceId, pageId) ? list : []));

async function loadClient(p: ClientPluginInfo, generation: number) {
  const mod = await import(/* @vite-ignore */ p.clientUrl!);
  const activate = mod.activate ?? mod.default;
  if (catalogueGeneration === generation && typeof activate === "function") await activateClient(p, activate);
}

/** Runs a plugin's browser code with the object it receives (apart from loading, which tests skip). */
export async function activateClient(p: Pick<ClientPluginInfo, "id">, activate: (sdk: ClientPluginApi) => unknown) {
  const generation = catalogueGeneration;
  const activationSession = pluginPolicySession();
  const ownsRegistration = () => generation === catalogueGeneration && activationSession === pluginPolicySession();
  const checkSession = (policy: ReturnType<typeof pluginPolicy>, stamp?: string) => {
    if (!ownsRegistration() || catalogueAccount !== policy?.accountId) throw new DOMException("Plugin session changed", "AbortError");
    checkPluginSession(policy, stamp);
    if (!enabled.has(p.id)) throw pluginDenied();
  };
  const scopedPage = (page: PluginPageInfo | null) =>
    ownsRegistration() && page && pluginAvailableInWorkspace(p.id, page.workspaceId, page.id) ? page : null;
  const sdk: ClientPluginApi = {
    id: p.id,
    React,
    locale: currentLocale(),
    api: async <T>(path: string, init?: { method?: string; body?: unknown }) => {
      const policy = pluginPolicy();
      const stamp = sessionStamp();
      checkSession(policy, stamp);
      const response = await pluginFetch(p.id, path, init);
      const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() as T : null as T;
      checkSession(policy, stamp);
      return data;
    },
    fetch: async (path, init) => {
      checkSession(pluginPolicy());
      return pluginFetch(p.id, path, init);
    },
    registerSelectionMenu: (menu) => {
      if (!ownsRegistration()) return;
      selectionMenuList.set(p.id, menu);
      appPluginsChanged();
    },
    registerPagePanel: (panel) => {
      if (!ownsRegistration()) return;
      pagePanelList.set(p.id, panel);
      appPluginsChanged();
    },
    registerAppWidget: (component) => {
      if (!ownsRegistration()) return;
      widgets.set(p.id, component);
      appPluginsChanged();
    },
    registerSidebarItem: (item) => {
      if (!ownsRegistration()) return;
      sidebarItems.set(p.id, item);
      appPluginsChanged();
    },
    registerAccountSection: (section) => {
      if (!ownsRegistration()) return;
      accountSections.set(p.id, section);
      appPluginsChanged();
    },
    // The palette reads the commands each time it opens: changing them re-renders nothing, so a plugin may
    // register them again as its state changes.
    registerCommands: (commands) => {
      if (!ownsRegistration()) return;
      commandLists.set(p.id, commands);
    },
    navigate: (path) => { if (ownsRegistration()) navigateFocusedPane(path); },
    currentPage: () => scopedPage(currentPage()),
    useCurrentPage: () => {
      useAppPluginsVersion();
      return scopedPage(useCurrentPage());
    },
    user: () => {
      const user = getSessionUser();
      const policy = pluginPolicy();
      return ownsRegistration() && user && catalogueAccount === user.id && policy?.accountId === user.id && !policy.denied
        ? { id: user.id, name: user.name, role: user.role }
        : null;
    },
    accountSession: () => (ownsRegistration() && pluginAvailable(p.id) ? pluginPolicy() : undefined),
    waitForAccountPolicy,
    ...(p.id === "timer" && {
      timerDrafts: {
        async destination(databaseId, workspaceId, signal) {
          const policy = pluginPolicy();
          const stamp = sessionStamp();
          checkSession(policy, stamp);
          const destination = await verifyTimerDestination(policy!.accountId, databaseId, workspaceId, signal);
          checkSession(policy, stamp);
          return destination;
        },
        mayUse: (destination) => ownsRegistration() && pluginAvailable(p.id) && destination.accountId === pluginPolicy()?.accountId && timerDestinationAccess(destination),
        accessLost: (destination) => workspaceAuthorization(destination.workspaceId) === "unavailable",
        scope: timerRecoveryScope,
        recovery: timerRecovery,
        subscribe(listener) {
          const stop = [subscribeAuthorization(listener), subscribeClientPolicy(listener)];
          return () => stop.forEach((unsubscribe) => unsubscribe());
        },
      } satisfies NonNullable<ClientPluginApi["timerDrafts"]>,
    }),
    onLive: (handler) => {
      if (!ownsRegistration()) return () => {};
      const handlers = liveHandlers.get(p.id) ?? new Set();
      handlers.add(handler);
      liveHandlers.set(p.id, handlers);
      return () => {
        handlers.delete(handler);
        if (!handlers.size && liveHandlers.get(p.id) === handlers) liveHandlers.delete(p.id);
      };
    },
    registerBlock: (blockId, component) => {
      if (!ownsRegistration()) return;
      renderers.set(`${p.id}.${blockId}`, component);
    },
    registerPageSection: (name, section) => {
      if (!ownsRegistration()) return;
      pageSections.set(`${p.id}.${name}`, section);
      appPluginsChanged();
    },
    registerPropertyType: (typeId, spec) => {
      if (!ownsRegistration()) return;
      cells.set(`${p.id}.${typeId}`, spec.Cell);
    },
    registerFileSource: (source) => {
      if (!ownsRegistration()) return;
      sources.set(p.id, source);
      appPluginsChanged();
    },
    ui: { Modal, Button, showDialog: (render, signal) => {
      const ownerPage = currentPage();
      const scope = pickerAccess ?? (ownerPage
        ? capturePluginAccess(p.id, ownerPage.workspaceId, ownerPage.id)
        : capturePluginAccess(p.id));
      return showDialog(render, signal, () => ownsRegistration() && scope());
    } },
  };
  await activate(sdk);
}

/** The plugins turned on; the app's frame is drawn again when they change. */
export function setEnabledPlugins(ids: readonly string[]) {
  const accountId = pluginPolicy()?.accountId;
  const principal = pluginPolicySession();
  if (catalogueSession === principal && ids.length === enabled.size && ids.every((id) => enabled.has(id))) return;
  if (catalogueSession !== principal) {
    catalogueGeneration++;
    // An activation can keep account data in its closures. Activate again for the next account.
    for (const contributions of [
      loaded,
      renderers,
      sources,
      cells,
      pageSections,
      selectionMenuList,
      pagePanelList,
      widgets,
      sidebarItems,
      commandLists,
      accountSections,
      liveHandlers,
      arriving,
      drawnIn,
    ]) {
      contributions.clear();
    }
    formulas.clear();
    enabledVersions.clear();
  }
  catalogueAccount = accountId;
  catalogueSession = principal;
  const next = new Set(ids);
  for (const id of enabled) if (!next.has(id)) enabledVersions.delete(id);
  for (const id of next) if (!enabledVersions.has(id)) enabledVersions.set(id, {});
  enabled.clear();
  for (const id of ids) enabled.add(id);
  appPluginsChanged();
}

/** The list this account last got, while the session here is still that account's. */
function readKept() {
  const accountId = pluginPolicy()?.accountId;
  return accountId && canUseOfflineOwner(accountId) ? readKeptPlugins(accountId) : undefined;
}

/** Makes a list of plugins the one in use: what is on, and what the app has to know of it. Their code comes apart. */
function adoptList(plugins: PluginList["plugins"]) {
  for (const p of plugins) embeds.set(p.id, p.embeds ?? []);
  setEnabledPlugins(plugins.filter((p) => p.enabled).map((p) => p.id));
  formulas.clear();
  // Of two with the same name, the first: the server refused the other.
  for (const p of plugins) for (const f of p.formulaFunctions) {
    const name = f.name.toLowerCase();
    if (!formulas.has(name)) formulas.set(name, { ...f, pluginId: p.id });
  }
}

function loadClients(plugins: ClientPluginInfo[]) {
  const generation = catalogueGeneration;
  return Promise.all(
    plugins
      .filter((p) => p.enabled && p.clientUrl)
      .map((p) => {
        let promise = loaded.get(p.clientUrl!);
        if (!promise) {
          const url = p.clientUrl!;
          arriving.add(p.id);
          promise = loadClient(p, generation)
            .catch((error) => {
              // A failed import must not permanently suppress later activation.
              if (catalogueGeneration === generation) loaded.delete(url);
              console.warn(`Plugin ${p.id}: could not load its browser code`, error);
            })
            .then(() => {
              if (catalogueGeneration !== generation) return;
              arriving.delete(p.id);
              appPluginsChanged();
            });
          loaded.set(url, promise);
        }
        return promise;
      }),
  );
}

/**
 * Starts with the list this device kept, if it has one: what it says is on shows until the server has answered, or for as
 * long as it can't be reached. Modules aren't taken from it: the page itself says which are off, and is newer.
 */
export function startFromKept(): ClientPluginInfo[] | undefined {
  const kept = readKept();
  if (!kept) return undefined;
  adoptList(kept.plugins);
  for (const place of kept.drawnIn) drawnIn.add(place);
  void loadClients(kept.plugins);
  appPluginsChanged();
  return kept.plugins;
}

export async function loadPlugins(signal?: AbortSignal): Promise<ClientPluginInfo[]> {
  const policy = pluginPolicy();
  const principal = pluginPolicySession();
  const kept = readKept();
  const { data, etag, fromOffline } = await apiIfChanged<PluginList>("/plugins", kept?.etag, signal);
  const checkSession = () => {
    signal?.throwIfAborted();
    if (principal !== pluginPolicySession()) throw new DOMException("Plugin session changed", "AbortError");
  };
  checkSession();
  // Without data, the one kept still holds.
  const { plugins, modulesOff } = data ?? kept!;
  if (!fromOffline && plugins.some((p) => p.enabled)) acceptPluginList(policy);
  setModulesOff(modulesOff ?? []);
  adoptList(plugins);
  if (data && etag && policy && !fromOffline && canUseOfflineOwner(policy.accountId)) {
    keepPlugins(policy.accountId, { etag, plugins, modulesOff, drawnIn: [...drawnIn] });
  }
  await loadClients(plugins);
  checkSession();
  appPluginsChanged();
  return plugins;
}

/** Column types that enabled plugins add to databases. */
export function usePluginPropertyTypes(workspaceId: string | null | undefined, databaseId: string) {
  useAppPluginsVersion();
  const plugins = usePlugins().data ?? [];
  return plugins.filter((p) => pluginAvailableInWorkspace(p.id, workspaceId, databaseId)).flatMap((p) => p.propertyTypes.map((type) => ({
    pluginId: p.id, ...type, current: capturePluginAccess(p.id, workspaceId, databaseId),
  })));
}

/**
 * Installed plugins. Pages wait for them: their content may hold plugin blocks. With a list kept from an earlier visit
 * they come at once, and `dataUpdatedAt` is 0 until the server has answered; without one, once the code of the enabled
 * ones is loaded. A failed refresh leaves the list as it was, and the editors made from it.
 */
export function usePlugins() {
  const policy = React.useSyncExternalStore(subscribeClientPolicy, pluginPolicy);
  const { user, loading } = useSession();
  const qc = useQueryClient();
  const accountId = user?.id;
  const key = ["plugins", accountId] as const;
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const kept = accountId && accountId === pluginPolicy()?.accountId && !qc.getQueryData(key) ? startFromKept() : undefined;
      if (kept) qc.setQueryData(key, kept, { updatedAt: 0 });
      return loadPlugins(signal);
    },
    enabled: !loading && accountId === policy?.accountId,
    staleTime: Infinity,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: (count, error) => error.name !== "AbortError" && count < 5,
  });
}
