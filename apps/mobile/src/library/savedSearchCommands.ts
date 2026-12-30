import { LOCALES, tIn } from "../reuse/i18n";
import type { Task, WriteTransaction } from "../storage";
import { heldReason } from "../database/refusals";
import type { MobileSavedSearchCommand } from "../reuse/discovery";

export function isSavedSearchCommand(command: { type: string }): command is MobileSavedSearchCommand {
  return command.type.startsWith("savedSearch.");
}

// The personal watermark is only reusable with the original fingerprints.
export function* removeSavedSearchAuthority(tx: WriteTransaction, key: "databaseId" | "workspaceId", id: string): Task<void> {
  const { changes } = yield* tx.run({ table: "personal_frames" }, "DELETE FROM personal_frames WHERE kind = 'savedSearch' AND frame ->> ? = ?", [
    "$.value.filters." + key,
    id,
  ]);
  if (changes) yield* tx.run({ table: "personal_sync" }, "DELETE FROM personal_sync");
}

export class SavedSearchRefusal extends Error {
  constructor(readonly reason: "duplicate" | "limit") {
    super(reason);
  }
}

export function savedSearchRefusalMessage(reason: string, detail?: string) {
  if (reason === "validation" && detail && LOCALES.some((locale) => detail === tIn(locale, "search.tooManySaved", { count: 100 })))
    return "mobileDiscovery.searchLimit";
  switch (reason) {
    case "duplicate":
      return "mobileDiscovery.duplicateSearch";
    case "limit":
      return "mobileDiscovery.searchLimit";
    case "target_deleted":
      return "mobileDiscovery.searchDeleted";
    case "dependency_failed":
      return "mobileDiscovery.searchDependency";
    case "conflicted":
      return "mobileSidebar.syncConflicted";
    default:
      return heldReason(reason);
  }
}
