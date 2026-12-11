import type { MobilePageCommand, MobileSidebarCommand } from "../reuse/contracts";
import type { JournalCommand } from "../sync/types";

export function isSidebarCommand(command: { type: string }): command is MobileSidebarCommand {
  switch (command.type) {
    case "favorite.add":
    case "favorite.remove":
    case "favorites.reorder":
    case "spaces.reorder":
    case "page.trash":
    case "page.restore":
    case "page.duplicate":
      return true;
    default:
      return false;
  }
}

export function isFavoriteCommand(command: JournalCommand) {
  return command.type === "favorite.add" || command.type === "favorite.remove" || command.type === "favorites.reorder";
}

export const pageActionCapabilities = {
  "page.deletePermanently": "deletePermanently",
  "page.setIcon": "setIcon",
  "page.setCover": "setCover",
  "row.duplicate": "duplicateRow",
} as const satisfies Record<MobilePageCommand["type"], string>;

export type PageActionCapability = (typeof pageActionCapabilities)[MobilePageCommand["type"]];

export function isPageActionCommand(command: { type: string }): command is MobilePageCommand {
  return Object.hasOwn(pageActionCapabilities, command.type);
}

export const lifecycleKey = (id: string) => "lifecycle:" + id;
