import { visibleCommand } from "../../policy/pending";
import type { RelatedRow } from "../../reuse/database";
import { conditionsOf, presentationDocumentSchema, type PresentationDocument } from "../../reuse/presentation";
import type { ReadTransaction, Task } from "../../storage";
import type { SyncEngine } from "../../sync/engine";
import { equalValue, type FieldValue } from "../../sync/editValues";
import { decodeOutbox, discardNotSent } from "../../sync/outbox";
import type { PageFrame } from "../../sync/types";
import { frameBodies, readableProjection, type ProjectionState } from "../model/replica";
import { compareDatabaseWatermark, selectionKey } from "../model/selection";
import type { DatabaseSelection } from "../model/types";
import { canConfigureProperties, canWriteProperties } from "../schema/choices";
import { viewScopeSql } from "../view-config/command";
import { isPresentationCommand, presentationCommandSql, type PresentationDraft } from "./command";
import { EditRefused } from "../refusals";

/** The document was changed by somebody else while it was edited: read it again before saving. */
export class PresentationChanged extends Error {
  constructor() {
    super("The presentation document changed.");
    this.name = "PresentationChanged";
  }
}

const same = (a: PresentationDocument | null, b: PresentationDocument | null) => equalValue(a as FieldValue, b as FieldValue);

function* storedPresentation(tx: ReadTransaction, selection: DatabaseSelection) {
  const state = yield* readableProjection(tx, selectionKey(selection));
  const [frame] = state ? yield* frameBodies(tx, state.key, ["presentation"]) : [];
  return state?.environment && frame?.type === "presentation" ? { state, environment: state.environment, frame } : undefined;
}

/** The last change made on this iPad that the copy of the database doesn't contain yet. */
function* lastChange(tx: ReadTransaction, state: ProjectionState): Task<{ id: string; document: PresentationDocument | null } | undefined> {
  const entries = decodeOutbox(
    yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
      `SELECT * FROM sync_outbox WHERE ${visibleCommand} AND ${presentationCommandSql} AND ${viewScopeSql} = ? AND generation = ?
     AND (state IN ('queued', 'sent') OR (state = 'applied' AND session = ?))
     AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) ORDER BY sequence DESC LIMIT 1`,
      [state.key, state.generation, state.session, state.key],
    ),
  );
  const command = entries[0]?.command;
  return command && isPresentationCommand(command) ? { id: entries[0]!.id, document: command.payload.document } : undefined;
}

/**
 * How the pages of a database's rows are arranged, with the changes made on this iPad. `version` null: somebody who can't
 * read the whole database has a part of it. Undefined: no copy is on this iPad.
 */
export function* readPresentation(tx: ReadTransaction, selection: DatabaseSelection) {
  const { databaseId } = selection;
  const source = yield* storedPresentation(tx, { databaseId });
  const own = selection.rowId || selection.owner ? yield* storedPresentation(tx, selection) : undefined;
  const change = source && (yield* lastChange(tx, source.state));
  // The copies of a row and of its database are refreshed at different times.
  const newest = source && own && compareDatabaseWatermark(own.environment.watermark, source.environment.watermark) > 0 ? own : (source ?? own);
  if (!newest) return;
  const { version, document } = newest.frame;
  return change ? { version, document: change.document, pending: true } : { version, document, pending: false };
}

/**
 * Queues a new document, `null` for the standard page. `from`: the document that was read and edited. A change that still
 * waits is named as what this one is based on, so several can be made without a connection.
 */
export function writePresentation(
  enqueue: SyncEngine["enqueuePresentation"],
  databaseId: string,
  from: PresentationDocument | null,
  document: PresentationDocument | null,
  canWrite: () => boolean,
  supersedes?: string,
  named: Record<string, RelatedRow> = {},
): Promise<string | undefined> {
  return enqueue(function* (tx, queue) {
    const stored = yield* storedPresentation(tx, { databaseId });
    if (!canWrite() || !stored?.state.session || !stored.state.generation)
      throw new EditRefused("mobileDatabase.unavailableHere", "The database is unavailable offline.");
    const { state, environment, frame } = stored;
    const [schema] = yield* frameBodies(tx, state.key, ["schema"]);
    const [catalog] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + databaseId]);
    if (
      schema?.type !== "schema" ||
      frame.version === null ||
      !canConfigureProperties({ databaseId }, schema) ||
      !canWriteProperties(catalog && (JSON.parse(catalog.frame) as PageFrame))
    )
      throw new EditRefused("mobileArrange.unavailable", "This database does not permit changes of its structure.");
    const previous = yield* lastChange(tx, state);
    const current = previous ? previous.document : frame.document;
    if (!same(current, from)) throw new PresentationChanged();
    if (same(current, document)) {
      if (supersedes && !(yield* discardNotSent(tx, supersedes)))
        throw new EditRefused("mobileSidebar.heldGone", "The edit is no longer available for review.");
      return;
    }
    const revision = environment.presentationRevision;
    if (!previous && revision?.version !== frame.version)
      throw new EditRefused("mobileProperty.refresh", "Refresh the database before changing its presentation.");
    const draft: PresentationDraft = {
      type: "presentation.update",
      // The command's own schema leaves this to the server: better refused here, while the person is still at it.
      payload: { databaseId, document: document && presentationDocumentSchema.parse(document) },
      base: { presentation: previous ? { commandId: previous.id } : revision!.revision },
      dependsOn: previous ? [previous.id] : [],
    };
    const [former] = supersedes
      ? yield* tx.all<{ named: string | null }>("SELECT effect->'$.view.named' AS named FROM sync_outbox WHERE id = ?", [supersedes])
      : [];
    const used = new Set(conditionsOf(document).flatMap(({ isAnyOf }) => isAnyOf));
    const titles = Object.entries({ ...(former?.named && (JSON.parse(former.named) as Record<string, RelatedRow>)), ...named }).filter(([id]) => used.has(id));
    const view = {
      ...(!previous && { original: { presentation: frame.version } }),
      ...(titles.length && { named: Object.fromEntries(titles) }),
    };
    return yield* queue(draft, Object.keys(view).length ? { view } : {}, { session: state.session!, generation: state.generation! }, supersedes);
  });
}
