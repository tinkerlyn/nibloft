import { ConnectionError } from "../../connection/errors";
import { directoryTable, forgetDirectories, keepDirectory, readKeptDirectory, type DirectoryEntry, type DirectoryKind } from "../../people/store";
import type { Replica } from "../../storage";
import { frameBodies, readableProjection } from "./replica";
import { rightsBeside } from "./rights";
import { selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport } from "./types";

/**
 * What a person picker can offer for a selection:
 * - `undefined`: the server has no directory (an older server). The picker offers the signed-in account, as before.
 * - `null`: the server has one, but it hasn't been read here yet and can't be read now (offline, or no access).
 * - the people of the browser's person picker for this account, as last read from the server.
 */
export type PersonDirectory = { users: readonly DirectoryEntry[] } | null | undefined;

function target(selection: DatabaseSelection): { kind: DirectoryKind; pageId: string } {
  return selection.rowId ? { kind: "row", pageId: selection.rowId } : { kind: "database", pageId: selection.databaseId };
}

/**
 * The person picker's directory for each followed database: kept in the account's replica beside the projection so
 * it works offline after a relaunch, revalidated with its revision when online. The replica removes it with the
 * selection, the page or the account (see people/store.ts). Nothing is held in memory, so whatever the replica
 * removes (account recovery, sign-out, lost access) is gone from the picker at once.
 */
export class PeopleDirectories {
  constructor(
    private readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
    private readonly now: () => number,
  ) {}

  supported() {
    return !!this.transport.people && this.transport.supportsPeople?.() === true;
  }

  async read(selection: DatabaseSelection): Promise<PersonDirectory> {
    if (!this.supported()) return undefined;
    if (!this.canRead() || this.replica.restoredFromBackup) return null;
    const { kind, pageId } = target(selection);
    const key = selectionKey(selection);
    const kept = await this.replica.readSnapshot(function* (tx) {
      if (!(yield* readableProjection(tx, key))) return null;
      return (yield* readKeptDirectory(tx, kind, pageId)) ?? null;
    });
    return kept && this.canRead() ? { users: kept.users } : null;
  }

  /** Read the directory again when the server says it changed. A refusal removes the kept copy. */
  async refresh(selection: DatabaseSelection, signal?: AbortSignal): Promise<void> {
    const people = this.transport.people;
    if (!people || !this.supported() || !this.canRead() || this.replica.restoredFromBackup) return;
    const { kind, pageId } = target(selection);
    const kept = await this.replica.readSnapshot((tx) => readKeptDirectory(tx, kind, pageId));
    const revision = kept?.revision;
    const session = await this.transport.session(signal);
    let answer: Awaited<ReturnType<typeof people>>;
    try {
      answer = await people({ databaseId: selection.databaseId, rowId: selection.rowId }, session, revision, signal);
    } catch (error) {
      if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404)) {
        await this.replica.write((tx) => forgetDirectories(tx, pageId, kind));
      }
      throw error;
    }
    const { canRead, now } = this;
    const key = selectionKey(selection);
    await this.replica.write(function* (tx) {
      // The projection may have been purged while the request ran: keep nothing for a page the device lost.
      if (!canRead() || !(yield* readableProjection(tx, key))) return false;
      // Unchanged: nothing to write, so open views are not told to read their names again.
      if ("notModified" in answer) return false;
      return yield* keepDirectory(tx, kind, pageId, answer, now());
    });
  }

  /**
   * Whom the server takes for this row, where only somebody who can open it can be named in it. Undefined: everybody in the
   * directory. Asked while the picker is open and not kept: who can open an item changes with its project.
   */
  async ofRow(selection: DatabaseSelection, rowId: string, signal?: AbortSignal): Promise<readonly DirectoryEntry[] | undefined> {
    const people = this.transport.people;
    if (!people || !this.supported() || !this.canRead() || this.replica.restoredFromBackup) return;
    const key = selectionKey(selection);
    const limited = await this.replica.readSnapshot(function* (tx) {
      if (!(yield* readableProjection(tx, key))) return false;
      const [schema] = yield* frameBodies(tx, key, ["schema"]);
      return schema?.type === "schema" && !!rightsBeside(schema)?.limits?.readers;
    });
    if (!limited) return;
    const answer = await people({ databaseId: selection.databaseId, rowId }, await this.transport.session(signal), undefined, signal);
    return "users" in answer && this.canRead() ? answer.users : undefined;
  }

  subscribe(listener: () => void) {
    return this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => [directoryTable, "database_selections", "sync_catalog", "sync_recovery"].includes(table))) listener();
    });
  }
}
