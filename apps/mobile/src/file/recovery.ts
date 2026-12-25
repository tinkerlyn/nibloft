import type { AccountRecoveryReason } from "../connection/types";
import { deadlineScopesTable, fileDeadlineCheck, fileDeadlineScope, readFileDeadlineScopes } from "../policy/file-access";
import type { QuarantineSalvage, ReadTransaction, Replica, Task } from "../storage";
import { readCatalogState } from "../sync/catalog";
import type { FileIntent } from "./create";
import { fileDestinationWritable } from "./queue";

type RecoveryEntry = { intent?: unknown; failure?: unknown };
const ended = (reason?: AccountRecoveryReason) =>
  reason === "session_revoked" || reason === "session_expired" || reason === "needs_sign_in";

function decode({ intent }: RecoveryEntry): FileIntent | undefined {
  if (typeof intent !== "string") return;
  try {
    const value = JSON.parse(intent) as FileIntent;
    if (typeof value.title === "string" && typeof value.destination?.workspaceId === "string" &&
        value.file?.contentType === "application/pdf" && /^[a-f0-9]{64}$/.test(value.file.hash)) return value;
  } catch {
    // A damaged record cannot establish that its contents may be shared or deleted.
  }
}

function held({ failure }: RecoveryEntry) {
  if (failure === null) return false;
  if (typeof failure !== "string") return true;
  try {
    const message = JSON.parse(failure)?.message;
    return typeof message !== "string" || message === "typedCreate.noAccess";
  } catch {
    return true;
  }
}

export function* readRecoveryFiles(tx: ReadTransaction, replica: Replica, reason?: AccountRecoveryReason): Task<RecoveryFiles> {
  const rows = yield* tx.all<{ intent: string; failure: string | null }>("SELECT intent, failure FROM file_page_outbox ORDER BY sequence");
  const catalog = yield* readCatalogState(tx);
  const scopes = yield* readFileDeadlineScopes(tx);
  const result = new RecoveryFiles();
  for (const row of rows) {
    const file = decode(row);
    const closed = reason !== undefined || !catalog || !!catalog.reset;
    const enrolled = scopes.some((scope) => scope === "" || scope === file?.destination.workspaceId);
    if (!file || held(row) || ended(reason) || (closed && enrolled)) {
      result.hold(file);
      continue;
    }
    if (catalog && !catalog.reset && !(yield* fileDestinationWritable(tx, file.destination))) {
      result.hold(file);
      continue;
    }
    const permitted = catalog && (yield* fileDeadlineCheck(tx, replica, file.destination, catalog.session));
    if (permitted && !permitted()) result.hold(file);
    else result.files.push({ file, permitted });
  }
  return result;
}

export function quarantinedRecoveryFiles(recovered: QuarantineSalvage, reason?: AccountRecoveryReason) {
  const outbox = recovered.featureWork.R03?.file_page_outbox;
  const scopes = recovered.featureWork.R03?.[deadlineScopesTable];
  const result = new RecoveryFiles();
  if (outbox && (!outbox.exact || outbox.unreadable > 0)) result.hold();
  for (const row of outbox?.rows ?? []) {
    const file = decode(row);
    if (
      !file || held(row) || ended(reason) || !scopes?.exact || scopes.unreadable > 0 ||
      scopes.rows.some(({ scope }) => {
        const id = fileDeadlineScope(scope);
        return id === undefined || id === "" || id === file.destination.workspaceId;
      })
    ) result.hold(file);
    else result.files.push({ file });
  }
  return result;
}

export class RecoveryFiles {
  readonly files: { file: FileIntent; permitted?: () => boolean }[] = [];
  readonly heldPageIds = new Set<string>();
  locked = false;
  unknown = false;

  hold(file?: FileIntent) {
    this.locked = true;
    if (file?.localPageId) this.heldPageIds.add(file.localPageId);
    this.unknown ||= !file;
  }

  allowed() {
    return this.files.every(({ permitted }) => permitted?.() !== false);
  }
}
