import type { MobileSidebarCommand } from "../reuse/contracts";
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

export const lifecycleKey = (id: string) => "lifecycle:" + id;
