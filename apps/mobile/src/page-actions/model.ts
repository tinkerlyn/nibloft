import type { MobileDiscovery } from "../reuse/contracts";
import { canDuplicateTypes } from "../reuse/sidebar";
import type { LifecycleResult } from "./edits";
import { MOBILE_COMMAND_REORDER_IDS_MAX } from "../reuse/contracts";
import { atLeast } from "../reuse/sharing";
import { canEditPageTitle, canMovePage, hasDocumentBody, resolvePageType, sidebarPageMenuActions } from "../reuse/sidebar";
import type { RowAction, Translate } from "../sidebar/model";
import type { PageFrame } from "../sync/types";

export const lifecycleLabels = {
  "favorite.add": "favorites.add",
  "favorite.remove": "favorites.remove",
  "favorites.reorder": "favorites.title",
  "page.duplicate": "page.duplicate",
  "page.trash": "page.trash",
  "page.restore": "trash.restore",
  "page.deletePermanently": "trash.deleteForever",
  "page.setIcon": "icon.change",
  "page.setCover": "cover.change",
  "row.duplicate": "page.duplicate",
} as const;

export type PageAction = keyof typeof lifecycleLabels;

export function lifecycleMenu({
  page,
  t,
  editable,
  sidebarCommands,
  pageCommands,
  starred,
  home,
  creatable,
  imports = [],
}: {
  page: PageFrame;
  t: Translate;
  editable: boolean;
  sidebarCommands: boolean;
  pageCommands: boolean;
  starred: boolean;
  home: boolean;
  creatable: readonly string[];
  imports?: readonly RowAction[];
}): RowAction[] {
  const pageType = resolvePageType(page.kind, page.pageType);
  const duplicate = !home && page.kind !== "row" && (hasDocumentBody(page) || page.kind === "database" || (pageType !== null && creatable.includes(pageType)));
  const move = pageCommands && editable && !home && canMovePage(page.kind, page.role);
  const actions = sidebarPageMenuActions({ editable, duplicate, move, imports: imports.length > 0 });
  return actions.flatMap<RowAction>((action) => {
    switch (action) {
      case "favorite": {
        const id = starred ? "favorite.remove" : "favorite.add";
        return sidebarCommands && !home ? [{ id, title: t(lifecycleLabels[id]) }] : [];
      }
      case "copy":
        return [{ id: "copy", title: t("page.copyLink"), group: 1 }];
      case "duplicate":
        return sidebarCommands ? [{ id: "page.duplicate", title: t("page.duplicate"), group: 1 }] : [];
      case "rename":
        return pageCommands && canEditPageTitle(page) ? [{ id: "rename", title: t("common.rename"), group: 1 }] : [];
      case "move":
        return [{ id: "move", title: t("page.moveTo"), group: 1 }];
      case "import":
        return imports.map((item) => ({ ...item, group: 1 }));
      case "trash":
        return sidebarCommands && !home && page.role === "full" ? [{ id: "page.trash", title: t("page.trash"), destructive: true, group: 1 }] : [];
    }
  });
}

export function headerMenu(options: Parameters<typeof lifecycleMenu>[0], parent: PageFrame | undefined, operations?: MobileDiscovery["operations"]) {
  const { page, editable, t } = options;
  // A directly shared page can be renamed in its header even when its space cannot be organised.
  const menu = lifecycleMenu({ ...options, editable: editable || (!!page.parentId && atLeast(parent?.role, "editor")) });
  const result = menu.filter(({ id }) => (id === "move" ? editable : id === "rename" ? canEditPageTitle(page) : true));
  if (options.pageCommands && canEditPageTitle(page) && !result.some(({ id }) => id === "rename")) {
    result.push({ id: "rename", title: t("common.rename"), group: 1 });
  }
  if (options.sidebarCommands && !options.home && page.role === "full" && !result.some(({ id }) => id === "page.trash")) {
    result.push({ id: "page.trash", title: t("page.trash"), destructive: true, group: 1 });
  }
  if (!options.home && canEditPageTitle(page)) {
    if (operations?.commands?.setIcon) result.push({ id: "page.setIcon", title: t("icon.change"), group: 1 });
    // The browser's typed surfaces expose an icon but do not have a cover picker.
    if (operations?.commands?.setCover && (hasDocumentBody(page) || page.kind === "database"))
      result.push({ id: "page.setCover", title: t("cover.change"), group: 1 });
  }
  if (page.kind === "row" && parent && canDuplicateRow(operations?.commands?.duplicateRow, parent, page, options.creatable)) {
    result.push({ id: "row.duplicate", title: t("page.duplicate"), group: 1 });
  }
  return result;
}

export function canDuplicateRow(
  advertised: boolean | undefined,
  database: Pick<PageFrame, "kind" | "role">,
  row: { pageType?: string | null },
  creatable: readonly string[],
) {
  return advertised === true && database.kind === "database" && atLeast(database.role, "editor") && canDuplicateTypes([row], creatable);
}

export function moveFavorite(ids: string[], id: string, offset: -1 | 1) {
  if (ids.length > MOBILE_COMMAND_REORDER_IDS_MAX) return;
  const from = ids.indexOf(id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= ids.length) return;
  const order = [...ids];
  [order[from], order[to]] = [order[to]!, order[from]!];
  return order;
}

export function offersPageAction(menu: readonly RowAction[], id: string) {
  return menu.some((item) => item.id === id && !item.reason);
}

export const lifecycleMessages = {
  needsRevision: "mobilePageActions.needsLifecycle",
  needsAppearance: "mobileSidebar.needsRevision",
  refreshTrash: "mobilePageActions.refreshTrash",
  unsentDocument: "mobilePageActions.unsentDocument",
} satisfies Partial<Record<LifecycleResult, Parameters<Translate>[0]>>;

export function trashUnavailableMessage(online: boolean): Parameters<Translate>[0] {
  return online ? "common.loading" : "mobilePageActions.connectForTrash";
}
