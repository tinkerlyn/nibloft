import * as React from "react";
import { createRoot } from "react-dom/client";
import { useQuery } from "@tanstack/react-query";
import { currentLocale, FormulaError, t, registerFormulaFunction, type ClientPluginInfo, type Locale } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import type { SelectionPanel } from "../editor/selectionPanel";
import type { JSONContent } from "@tiptap/core";
import { Button, Modal } from "../components/ui";
import type { UploadedFile } from "../editor/upload";
import type { Action } from "../lib/actions";
import { navigateFocusedPane } from "../lib/panes";
import { getSessionUser } from "../lib/session";
import { currentPage, useCurrentPage } from "./currentPage";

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

/** Somewhere else files can come from (a cloud drive…): offered next to "upload" in pages and "File" columns. */
export interface PluginFileSource {
  /** Shown as "From <label>" and as a "/" command. */
  label: string;
  /** An emoji. */
  icon?: string;
  /** Extra words that find it in the "/" menu. */
  keywords?: string;
  /** Lets the user pick files and attaches copies of them to the page; resolves with nothing when cancelled. */
  pick: (ctx: { pageId: string; multiple: boolean }) => Promise<UploadedFile[] | undefined | null>;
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
  databaseId: string | null;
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
  fetch: (path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }) => Promise<Response>;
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
  onLive: (handler: (data: unknown) => void) => () => void;
  /** Renders a block declared in the manifest. */
  registerBlock: (blockId: string, component: React.ComponentType<PluginBlockProps>) => void;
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
    showDialog: <T>(render: (close: (value?: T) => void) => React.ReactNode) => Promise<T | undefined>;
  };
}

/** Draws a dialog in a root of its own, outside the page's content (whose styles it must not inherit). */
function showDialog<T>(render: (close: (value?: T) => void) => React.ReactNode): Promise<T | undefined> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const close = (value?: T) => {
      root.unmount();
      host.remove();
      resolve(value);
    };
    root.render(React.createElement(React.Fragment, null, render(close)));
  });
}

const renderers = new Map<string, React.ComponentType<PluginBlockProps>>();
const loaded = new Map<string, Promise<void>>();
const formulaStubs = new Map<string, () => void>();
const enabled = new Set<string>();
const sources = new Map<string, PluginFileSource>();
const cells = new Map<string, React.ComponentType<PluginPropertyCellProps>>();
const selectionMenuList = new Map<string, PluginSelectionMenu>();
const pagePanelList = new Map<string, PluginPagePanel>();
const widgets = new Map<string, React.ComponentType<Record<string, never>>>();
const sidebarItems = new Map<string, PluginSidebarItem>();
const commandLists = new Map<string, PluginCommand[]>();
const accountSections = new Map<string, PluginAccountSection>();
const liveHandlers = new Map<string, Set<(data: unknown) => void>>();

let revision = 0;
const appListeners = new Set<() => void>();
function appPluginsChanged() {
  revision++;
  appListeners.forEach((listener) => listener());
}

function subscribeToAppPlugins(listener: () => void) {
  appListeners.add(listener);
  return () => appListeners.delete(listener);
}

/** Updates the app when contributions arrive, are replaced, or are turned off. */
export const useAppPluginsVersion = () => React.useSyncExternalStore(subscribeToAppPlugins, () => revision);
export const appWidgets = () => [...widgets].filter(([id]) => enabled.has(id));
export const pluginSidebarItems = () => [...sidebarItems].filter(([id]) => enabled.has(id));
export const pluginAccountSections = () => [...accountSections].filter(([id]) => enabled.has(id));

export function pluginActions(): Action[] {
  const actions: Action[] = [];
  for (const [id, commands] of commandLists) {
    if (!enabled.has(id)) continue;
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
            if (enabled.has(id)) await command.run();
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
  if (!enabled.has(pluginId)) return;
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
export const pagePanels = () =>
  [...pagePanelList.entries()].filter(([id, p]) => enabled.has(id) && (p.visible?.() ?? true)).map(([id, panel]) => ({ id, panel }));

/** Selection menus of enabled plugins, those that want to be shown now. */
export const selectionMenus = () =>
  [...selectionMenuList.entries()].filter(([id, m]) => enabled.has(id) && m.actions.length && (m.visible?.() ?? true)).map(([id, menu]) => ({ id, menu }));

/** A plugin route, its answer handed over as it arrives. */
async function pluginFetch(pluginId: string, path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`/api/plugins/${pluginId}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      credentials: "same-origin",
      headers: init.body === undefined ? {} : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new ApiError(0, "offline", t("offline.unavailable"));
  }
  if (!res.ok) {
    const data = res.headers.get("content-type")?.includes("application/json") ? await res.json().catch(() => null) : null;
    throw new ApiError(res.status, data?.error ?? "error", data?.message ?? t("common.errorStatus", { status: res.status }));
  }
  return res;
}

/** Places to pick files from, of enabled plugins. */
export const fileSources = () => [...sources.entries()].filter(([id]) => enabled.has(id)).map(([, s]) => s);

/** The cell component of a plugin's column type, when the plugin is on. */
export const propertyCell = (pluginId: string, typeId: string) => (enabled.has(pluginId) ? cells.get(`${pluginId}.${typeId}`) : undefined);

export const blockRenderer = (pluginId: string, blockId: string) => (enabled.has(pluginId) ? renderers.get(`${pluginId}.${blockId}`) : undefined);

async function loadClient(p: ClientPluginInfo) {
  try {
    const mod = await import(/* @vite-ignore */ p.clientUrl!);
    const activate = mod.activate ?? mod.default;
    if (typeof activate === "function") await activateClient(p, activate);
  } catch (e) {
    // One broken plugin must not break the editor: its blocks show a placeholder.
    console.warn(`Plugin ${p.id}: could not load its browser code`, e);
  }
}

/** Runs a plugin's browser code with the object it receives (apart from loading, which tests skip). */
export async function activateClient(p: Pick<ClientPluginInfo, "id">, activate: (sdk: ClientPluginApi) => unknown) {
  const sdk: ClientPluginApi = {
    id: p.id,
    React,
    locale: currentLocale(),
    api: (path, init) => api(`/plugins/${p.id}${path}`, init),
    fetch: (path, init) => pluginFetch(p.id, path, init),
    registerSelectionMenu: (menu) => {
      selectionMenuList.set(p.id, menu);
    },
    registerPagePanel: (panel) => {
      pagePanelList.set(p.id, panel);
    },
    registerAppWidget: (component) => {
      widgets.set(p.id, component);
      appPluginsChanged();
    },
    registerSidebarItem: (item) => {
      sidebarItems.set(p.id, item);
      appPluginsChanged();
    },
    registerAccountSection: (section) => {
      accountSections.set(p.id, section);
      appPluginsChanged();
    },
    // The palette reads the commands each time it opens: changing them re-renders nothing, so a plugin may
    // register them again as its state changes.
    registerCommands: (commands) => {
      commandLists.set(p.id, commands);
    },
    navigate: navigateFocusedPane,
    currentPage,
    useCurrentPage,
    user: () => {
      const user = getSessionUser();
      return user ? { id: user.id, name: user.name, role: user.role } : null;
    },
    onLive: (handler) => {
      const handlers = liveHandlers.get(p.id) ?? new Set();
      handlers.add(handler);
      liveHandlers.set(p.id, handlers);
      return () => {
        handlers.delete(handler);
        if (!handlers.size && liveHandlers.get(p.id) === handlers) liveHandlers.delete(p.id);
      };
    },
    registerBlock: (blockId, component) => {
      renderers.set(`${p.id}.${blockId}`, component);
    },
    registerPropertyType: (typeId, spec) => {
      cells.set(`${p.id}.${typeId}`, spec.Cell);
    },
    registerFileSource: (source) => {
      sources.set(p.id, source);
    },
    ui: { Modal, Button, showDialog },
  };
  await activate(sdk);
}

/** The plugins turned on; the app's frame is drawn again when they change. */
export function setEnabledPlugins(ids: readonly string[]) {
  if (ids.length === enabled.size && ids.every((id) => enabled.has(id))) return;
  enabled.clear();
  for (const id of ids) enabled.add(id);
  appPluginsChanged();
}

async function loadPlugins(): Promise<ClientPluginInfo[]> {
  const { plugins } = await api<{ plugins: ClientPluginInfo[] }>("/plugins");
  setEnabledPlugins(plugins.filter((p) => p.enabled).map((p) => p.id));
  await Promise.all(
    plugins
      .filter((p) => p.enabled && p.clientUrl)
      .map((p) => {
        let promise = loaded.get(p.clientUrl!);
        if (!promise) loaded.set(p.clientUrl!, (promise = loadClient(p)));
        return promise;
      }),
  );
  // Formula functions of plugins are computed by the server; the editor only needs to know them.
  const names = new Set<string>();
  for (const f of plugins.flatMap((p) => p.formulaFunctions)) {
    names.add(f.name);
    if (formulaStubs.has(f.name)) continue;
    try {
      const run = () => {
        throw new FormulaError(t("formula.error.serverOnly", { name: f.name }));
      };
      formulaStubs.set(f.name, registerFormulaFunction(f.name, { min: f.min, max: f.max, help: f.help, run }));
    } catch {
      // Same name as a built-in function: the server refused it too.
    }
  }
  for (const [name, remove] of formulaStubs) if (!names.has(name)) (remove(), formulaStubs.delete(name));
  return plugins;
}

/** Column types that enabled plugins add to databases. */
export function usePluginPropertyTypes() {
  const plugins = usePlugins().data ?? [];
  return plugins.filter((p) => p.enabled).flatMap((p) => p.propertyTypes.map((type) => ({ pluginId: p.id, ...type })));
}

/** Installed plugins, with the browser code of the enabled ones loaded. Pages wait for it: their content may hold plugin blocks. */
export function usePlugins() {
  return useQuery({ queryKey: ["plugins"], queryFn: loadPlugins, staleTime: Infinity, retry: 5 });
}
