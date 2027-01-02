import { pendingFileRows } from "../file/sidebar";
import { writableParent } from "../file/create";
import { lifecycleMenu } from "../page-actions/model";
import { noFeatures, type Features } from "../features/context";
import { placesIn } from "../features/places";
import type { SearchLocator } from "../search/query";
import { canReadShares } from "../sharing/model";
import { MOBILE_COMMAND_REORDER_IDS_MAX } from "../reuse/contracts";
import { type MessageKey } from "../reuse/i18n";
import { canOrganise, hasDocumentBody, resolvePageType } from "../reuse/sidebar";
import { sidebarShortcuts, type ShortcutId } from "./shortcuts";
import type { PageNode, PageTree } from "../sync";
import type { PageFrame } from "../sync/types";
import type { Team } from "../teams/client";
import { teamWorkspaceFilter } from "../teams/context";
import type { TeamContext } from "../teams/discovery";

export type Translate = (key: MessageKey, variables?: Record<string, string | number>) => string;
export type Target = { type: "page"; id: string; locator?: SearchLocator; databaseId?: string } | { type: "destination"; id: string };
export type RowKind = "destination" | "tool" | "plugin" | "page" | "favorite" | "section" | "action" | "account" | "status" | "empty";
export type RowAction = { id: string; title: string; reason?: string; destructive?: boolean; group?: number };
export type SidebarRow = {
  id: string;
  kind: RowKind;
  depth: number;
  title: string;
  icon: string | null;
  symbol?: string;
  pageType: string | null;
  expanded: boolean;
  hasChildren: boolean;
  untitled?: boolean;
  moveEarlier?: boolean;
  moveLater?: boolean;
  actions: RowAction[];
  target?: Target;
  parentRow?: string;
  workspaceId?: string;
  note?: string;
  /** The account row's update warning for administrators, as the browser words it. */
  warning?: string;
  drag?: boolean;
  drop?: boolean;
  nest?: boolean;
};
export type SidebarModel = {
  rows: SidebarRow[];
  bodyStart: number;
  footerStart: number;
};

export const emptyTree: PageTree = { spaces: [], shared: [], favorites: [], recents: [], sidebar: undefined };
export const pageTitle = (page: PageFrame, t: Translate) => page.title.trim() || t("common.untitled");
export const canOrganize = canOrganise;

function navigationActions(t: Translate): RowAction[] {
  return [
    { id: "open", title: t("mobileSidebar.open") },
    { id: "newTab", title: t("mobileSidebar.newTab") },
    { id: "side", title: t("mobileSidebar.side") },
  ];
}

export function pageActions(options: {
  page: PageFrame;
  variant: "space" | "shared" | "favorite";
  editable: boolean;
  t: Translate;
  commands: boolean;
  creatable: readonly string[];
  guest?: boolean;
  imports?: readonly RowAction[];
  sidebarCommands?: boolean;
  starred?: boolean;
  home?: boolean;
}): RowAction[] {
  const { page, variant, editable, t } = options;
  const canCreate = !options.guest && writableParent(page) && options.creatable.length > 0;
  const createTitle = t(page.kind === "database" ? "table.newRow" : "tree.addSubpage");
  if (options.sidebarCommands !== undefined) {
    const canEditTree = variant === "space" && editable;
    return [
      ...navigationActions(t),
      ...lifecycleMenu({
        page,
        t,
        editable: canEditTree,
        sidebarCommands: options.sidebarCommands,
        pageCommands: options.commands,
        starred: options.starred === true,
        home: options.home === true,
        creatable: options.creatable,
        imports: options.imports,
      }),
      ...(canReadShares(page.role) ? [{ id: "share", title: t("share.button"), group: 2 }] : []),
      ...(canEditTree && options.commands && canCreate ? [{ id: "new", title: createTitle, group: 2 }] : []),
    ];
  }
  const unavailable = t("mobileSidebar.commandUnavailable");
  const noCommands = options.commands ? undefined : unavailable;
  // The mobile command requires full page access in addition to the space role.
  const notOrganizable = page.role === "full" ? noCommands : unavailable;
  const actions: RowAction[] = [...navigationActions(t), { id: "copy", title: t("page.copyLink"), group: 1 }, ...(options.imports ?? [])];
  if (canReadShares(page.role)) actions.push({ id: "share", title: t("share.button"), group: 1 });
  if (variant !== "space" || !editable) return actions;
  actions.push(
    { id: "rename", title: t("common.rename"), reason: noCommands, group: 1 },
    { id: "move", title: t("page.moveTo"), reason: notOrganizable, group: 1 },
  );
  if (canCreate) {
    actions.push({ id: "new", title: createTitle, reason: noCommands, group: 1 });
  }
  return actions;
}

export type SidebarTree = PageTree & { workspaceContext?: { context: TeamContext; teams?: Team[] } };

export type SidebarOptions = {
  tree: SidebarTree;
  t: Translate;
  open: ReadonlySet<string>;
  closed: ReadonlySet<string>;
  guest: boolean;
  readable?: { home: boolean };
  account: string;
  avatar?: string;
  icons?: ReadonlyMap<string, string | null>;
  version?: string;
  status?: string;
  timer?: boolean;
  commands: boolean;
  sidebarCommands?: boolean;
  trash?: boolean;
  creatable: readonly string[];
  rowTypes?: readonly string[];
  hidden?: readonly string[];
  shortcutOrder?: readonly ShortcutId[];
  /** Those that are on in a space have their places under its name. */
  features?: Features;
  importActions?: { spaces: ReadonlyMap<string, RowAction[]>; pages: ReadonlyMap<string, RowAction[]> };
};

export function buildSidebar(options: SidebarOptions): SidebarModel {
  const { t, tree, guest } = options;
  const flags = options.hidden ?? tree.sidebar?.hidden ?? [];
  const hidden = new Set(flags);
  const rows: SidebarRow[] = [];
  const menus = new Map<string, RowAction[]>();
  const favoriteIds = tree.favorites.map(({ id }) => id);
  const favorites = new Set(favoriteIds);
  // Local images come only from the app's own cache (`icons`), never from a page's stored icon.
  const displayIcon = (icon: string | null) => icon && (options.icons?.get(icon) ?? (/^file:/i.test(icon) ? null : icon));
  const append = (row: Pick<SidebarRow, "id" | "kind" | "title"> & Partial<SidebarRow>) =>
    rows.push({
      depth: 0,
      icon: null,
      pageType: null,
      expanded: false,
      hasChildren: false,
      actions: [],
      ...row,
    });

  const { appendFiles, hasFiles } = pendingFileRows(tree, t, append);

  function destination(id: string, title: string, symbol: string, kind: RowKind = "destination") {
    append({ id, title, symbol, kind, actions: kind === "tool" ? [] : navigationActions(t), target: { type: "destination", id } });
  }
  function section(id: string, title: string, symbol: string, options: Partial<SidebarRow> = {}) {
    const expanded = !closed.has(id);
    append({ id, kind: "section", title, symbol, expanded, hasChildren: true, ...options });
    return expanded;
  }
  function appendPage(
    page: PageFrame,
    variant: "space" | "shared" | "favorite",
    depth: number,
    hasChildren: boolean,
    parentRow: string,
    editable: boolean,
    siblings: { earlier: boolean; later: boolean } = { earlier: false, later: false },
  ) {
    const kind = variant === "favorite" ? "favorite" : "page";
    const id = variant === "favorite" ? "favorite:" + page.id : "page:" + page.id;
    const imports = options.importActions?.pages.get(page.id);
    const importKey = imports?.map(({ id }) => id).join(",") ?? "";
    const starred = favorites.has(page.id);
    const home = page.id === tree.sidebar?.homePageId;
    const menuKey = JSON.stringify([variant, editable, page.role, page.kind, page.pageType, page.locked, starred, home, importKey]);
    let actions = menus.get(menuKey);
    if (!actions) {
      actions = pageActions({
        imports,
        page,
        variant,
        guest,
        editable,
        t,
        commands: options.commands,
        sidebarCommands: options.sidebarCommands,
        starred,
        home,
        creatable: page.kind === "database" ? (options.rowTypes ?? options.creatable) : options.creatable,
      });
      menus.set(menuKey, actions);
    }
    if (variant === "favorite" && options.sidebarCommands) {
      actions = [...actions];
      if (siblings.earlier) actions.push({ id: "favoriteEarlier", title: t("mobileSidebar.moveEarlier"), group: 2 });
      if (siblings.later) actions.push({ id: "favoriteLater", title: t("mobileSidebar.moveLater"), group: 2 });
    }
    const drag = editable && actions.some(({ id, reason }) => id === "move" && !reason);
    append({
      id,
      kind,
      depth,
      title: pageTitle(page, t),
      icon: displayIcon(page.icon),
      pageType: page.kind === "database" ? "database" : resolvePageType(page.kind, page.pageType),
      expanded: open.has(id),
      hasChildren,
      target: { type: "page", id: page.id },
      parentRow,
      untitled: !page.title.trim(),
      drag,
      moveEarlier: drag && siblings.earlier,
      moveLater: drag && siblings.later,
      drop: variant === "space" && editable,
      nest: hasDocumentBody(page),
      workspaceId: page.workspaceId,
      actions,
    });
    return id;
  }
  function forest(roots: PageNode[], variant: "space" | "shared", sectionId: string, editable: boolean) {
    // The engine projects the server's sort inputs, so the list can preserve the forest's order.
    // Use a stack to handle deeply nested catalogs without depending on the JS stack size.
    const pending: { node: PageNode; depth: number; parent: string; earlier: boolean; later: boolean }[] = [];
    function add(nodes: PageNode[], depth: number, parent: string) {
      for (let i = nodes.length - 1; i >= 0; i--) pending.push({ node: nodes[i]!, depth, parent, earlier: i > 0, later: i < nodes.length - 1 });
    }
    add(roots, 0, sectionId);
    while (pending.length) {
      const { node, depth, parent, earlier, later } = pending.pop()!;
      const id = appendPage(node.page, variant, depth, node.children.length > 0 || hasFiles("page:" + node.page.id), parent, editable, { earlier, later });
      if (open.has(id)) {
        appendFiles(id, depth + 1);
        add(node.children, depth + 1, id);
      }
    }
  }

  const { open, closed } = options;
  if (options.status) destination("status", options.status, "arrow.trianglehead.clockwise", "status");
  for (const tile of sidebarShortcuts({ t, guest, readable: options.readable, timer: options.timer, hidden: flags, order: options.shortcutOrder })) {
    if (tile.hidden) continue;
    const { id, title, symbol, kind } = tile;
    destination(id, title, symbol, kind);
  }
  // A third-party plugin's sidebar item runs browser code, which the iPad never loads. List it as the browser does, inert.
  if (!guest) {
    for (const plugin of tree.sidebar?.plugins ?? []) {
      if (!plugin.enabled || plugin.id === "timer" || hidden.has("plugin:" + plugin.id)) continue;
      append({ id: "plugin:" + plugin.id, kind: "plugin", title: plugin.title.trim() || plugin.id, icon: displayIcon(plugin.icon), note: t("mobileSidebar.pluginInBrowser") });
    }
  }
  const bodyStart = rows.length;
  appendFiles(undefined, 0);
  if (tree.favorites.length && !hidden.has("favorites") && section("favorites", t("favorites.title"), "star")) {
    for (const [index, page] of tree.favorites.entries()) {
      const earlier = index > 0 && favoriteIds.length <= MOBILE_COMMAND_REORDER_IDS_MAX;
      const later = index < favoriteIds.length - 1 && favoriteIds.length <= MOBILE_COMMAND_REORDER_IDS_MAX;
      appendPage(page, "favorite", 0, false, "favorites", false, { earlier, later });
    }
  }
  const showSpace = tree.workspaceContext && teamWorkspaceFilter(tree.workspaceContext.context, tree.workspaceContext.teams);
  for (const { space, roots } of tree.spaces) {
    if (showSpace && !showSpace(space.id)) continue;
    const id = "space:" + space.id;
    const editable = canOrganize(space);
    const actions: RowAction[] = [];
    actions.push({ id: "spaceSettings", title: t("workspace.settings") });
    if (!guest && editable && options.creatable.length)
      actions.push({ id: "spaceNew", title: t("page.new"), reason: options.commands ? undefined : t("mobileSidebar.commandUnavailable") });
    actions.push(...(options.importActions?.spaces.get(space.id) ?? []));
    if (!section(id, space.name, "person.2", { icon: displayIcon(space.icon), actions, workspaceId: space.id, drop: editable })) continue;
    for (const place of placesIn(options.features ?? noFeatures, space.id)) {
      const target: Target = { type: "destination", id: place.id };
      append({ id: place.id, kind: "destination", title: t(place.title), symbol: place.symbol, target, parentRow: id, actions: navigationActions(t) });
    }
    appendFiles(id, 0);
    if (roots.length) forest(roots, "space", id, editable);
    else if (!hasFiles(id)) append({ id: id + ":empty", kind: "empty", title: t("tree.empty"), parentRow: id });
  }
  if (tree.shared.length && !hidden.has("shared") && section("shared", t("sidebar.shared"), "person.2")) forest(tree.shared, "shared", "shared", false);
  const footerStart = rows.length;
  const actions: RowAction[] = [
    { id: "account", title: t("account.title") },
    { id: "offline", title: t("offline.label") },
  ];
  // The server sends the newer version only to administrators who haven't dismissed it.
  const update = !guest && tree.sidebar?.updateWarning;
  if (update) actions.push({ id: "administration", title: t("admin.title") });
  if (!guest) actions.push({ id: "newSpace", title: t("workspace.new"), group: 1 });
  actions.push({ id: "logout", title: t("auth.logout"), group: 2, destructive: true });
  append({
    id: "profile",
    kind: "account",
    title: options.account,
    icon: options.avatar,
    note: options.version ? "v" + options.version : undefined,
    warning: update ? t("update.available", { version: update }) : undefined,
    actions,
  });
  if (!guest && options.trash !== false && !hidden.has("trash")) destination("trash", t("trash.title"), "trash");
  return { rows, bodyStart, footerStart };
}

export function indexCatalog(tree: PageTree) {
  const pages = new Map<string, PageFrame>();
  const spaces = new Map(tree.spaces.map(({ space }) => [space.id, space]));
  const siblings = new Map<string, PageFrame[]>();
  const sections = [...tree.spaces.map(({ space, roots }) => ({ id: space.id, roots })), { id: "", roots: tree.shared }];
  for (const { id, roots } of sections) {
    const pending = [{ nodes: roots, parent: null as string | null }];
    while (pending.length) {
      const { nodes, parent } = pending.pop()!;
      siblings.set(
        siblingKey(id, parent),
        nodes.map(({ page }) => page),
      );
      for (const { page, children } of nodes) {
        pages.set(page.id, page);
        if (children.length) pending.push({ nodes: children, parent: page.id });
      }
    }
  }
  for (const page of [...tree.favorites, ...tree.recents]) if (!pages.has(page.id)) pages.set(page.id, page);
  for (const page of tree.unlisted ?? []) if (!pages.has(page.id)) pages.set(page.id, page);
  return { pages, spaces, siblings };
}

type CatalogIndex = ReturnType<typeof indexCatalog>;
export const siblingKey = (workspaceId: string, parentId: string | null) => JSON.stringify([workspaceId, parentId]);

export function breadcrumb(index: CatalogIndex, page: PageFrame, t: Translate) {
  const crumbs: { id: string; title: string }[] = [];
  const visited = new Set([page.id]);
  let parent = page.parentId ? index.pages.get(page.parentId) : undefined;
  while (parent && !visited.has(parent.id)) {
    visited.add(parent.id);
    crumbs.push({ id: parent.id, title: pageTitle(parent, t) });
    parent = parent.parentId ? index.pages.get(parent.parentId) : undefined;
  }
  const space = index.spaces.get(page.workspaceId);
  return { space: space?.name ?? t("sidebar.shared"), ancestors: crumbs.reverse() };
}

export function containsPage(pages: CatalogIndex["pages"], root: string, descendant: string) {
  const visited = new Set<string>();
  let id: string | null = descendant;
  while (id && !visited.has(id)) {
    if (id === root) return true;
    visited.add(id);
    id = pages.get(id)?.parentId ?? null;
  }
  return false;
}

export type Placement = { workspaceId: string; parentId: string | null; index?: number };
export function currentCreatePlacement(page: PageFrame | undefined, catalog: CatalogIndex): Placement | undefined {
  if (page && writableParent(page) && (page.kind === "database" || canOrganize(catalog.spaces.get(page.workspaceId)))) {
    return { workspaceId: page.workspaceId, parentId: page.id };
  }
  for (const space of catalog.spaces.values()) {
    if (canOrganize(space)) return { workspaceId: space.id, parentId: null };
  }
}

export function dropPlacement(index: CatalogIndex, sourceId: string, target: SidebarRow, zone: "before" | "inside" | "after"): Placement | undefined {
  const source = index.pages.get(sourceId);
  const workspaceId = target.workspaceId;
  if (!source || source.role !== "full" || !target.drop || !workspaceId || !canOrganize(index.spaces.get(workspaceId))) return;
  if (target.kind === "section") return { workspaceId, parentId: null };
  const page = target.target && index.pages.get(target.target.id);
  if (!page || containsPage(index.pages, sourceId, page.id)) return;
  if (zone === "inside") return target.nest ? { workspaceId, parentId: page.id } : undefined;
  const parentId = page.parentId;
  const siblings = index.siblings
    .get(siblingKey(workspaceId, page.tree?.parentId ?? null))
    ?.filter((item) => item.id !== sourceId && item.parentId === parentId);
  const rank = siblings?.findIndex(({ id }) => id === page.id) ?? -1;
  if (rank < 0) return;
  return { workspaceId, parentId, index: rank + (zone === "after" ? 1 : 0) };
}

export function insertAtEnd(catalog: CatalogIndex, source: PageFrame, placement: Placement): Placement {
  if (placement.index !== undefined) return placement;
  const siblings = catalog.siblings.get(siblingKey(placement.workspaceId, placement.parentId));
  return { ...placement, index: siblings?.filter(({ id, parentId }) => id !== source.id && parentId === placement.parentId).length ?? 0 };
}

export function moveDestinations(catalog: CatalogIndex, source: PageFrame, query: string, t: Translate) {
  const match = (str: string) => str.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const canLeave = canOrganize(catalog.spaces.get(source.workspaceId));
  const spaceIds = canLeave ? [...catalog.spaces.values()].filter(canOrganize).map(({ id }) => id) : [source.workspaceId];
  return spaceIds.flatMap((id) => {
    const space = catalog.spaces.get(id);
    const root =
      space && canOrganize(space) && match(space.name) && (id !== source.workspaceId || source.parentId !== null)
        ? [{ id: "root:" + id, title: space.name + " · " + t("page.moveRoot"), placement: { workspaceId: id, parentId: null } }]
        : [];
    const parents = [...catalog.pages.values()].filter(
      (page) =>
        page.workspaceId === id &&
        (page.role === "editor" || page.role === "full") &&
        page.kind === "page" &&
        hasDocumentBody(page) &&
        page.id !== source.parentId &&
        !containsPage(catalog.pages, source.id, page.id) &&
        match(pageTitle(page, t)),
    );
    return [
      ...root,
      ...parents.map((page) => ({
        id: page.id,
        title: (space ? space.name + " › " : "") + pageTitle(page, t),
        placement: { workspaceId: id, parentId: page.id },
      })),
    ];
  });
}
