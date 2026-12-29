import { currentLocale, viewFilters } from "@nibloft/shared";
import { conditionsOf } from "@nibloft/shared/narrow-database";
import { listProperties, listViews, optionConditions } from "../../databases.js";
import type { Db, DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { storedPresentation } from "../../stored-presentation.js";
import type { databaseFrameIndex, DeltaHead, FrameDelta, IndexedFrame } from "./frame-index.js";
import { MAX_BYTES, MAX_RELATION_VALUES, MAX_ROWS } from "./limits.js";
import { projectDatabase, type DatabaseSelection, type selectionAccess } from "./projection.js";
import { MAX_DELTA_ROWS, type DatabaseEvent, type databaseDeltaJournal } from "./revisions.js";

export const rowKey = (id: string) => JSON.stringify(["row", id]);
export const relatedKey = (databaseId: string, id: string) => JSON.stringify(["relatedRow", databaseId, id]);

export function eventFrameKeys(source: string, events: DatabaseEvent[]) {
  return [
    ...new Set(events.flatMap(({ databaseId, rowId }) => (rowId ? [...(databaseId === source ? [rowKey(rowId)] : []), relatedKey(databaseId, rowId)] : []))),
  ];
}

export function frameDelta(frame: IndexedFrame): FrameDelta | undefined {
  return frame.delta ? (JSON.parse(frame.delta) as FrameDelta) : undefined;
}

export function databaseDeltaProjection(sqlite: Db["$client"], journal: ReturnType<typeof databaseDeltaJournal>, index: ReturnType<typeof databaseFrameIndex>) {
  const live = "kind = 'row' AND template = 0 AND deleted_at IS NULL AND position + 0 IS NOT NULL";
  const currentRows = sqlite.prepare<[string, string], { id: string; position: number; created: number }>(`
    SELECT pages.id, position, created_at AS created FROM json_each(?) j CROSS JOIN pages
    WHERE pages.id = j.value AND parent_id = ? AND ${live}
  `);
  const seek = `SELECT id FROM pages INDEXED BY mobile_database_delta_order_idx WHERE parent_id = ? AND ${live}`;
  const previous = sqlite
    .prepare<[string, number, number], string>(
      `
    ${seek} AND (position, created_at) < (?, ?) ORDER BY position DESC, created_at DESC LIMIT 1
  `,
    )
    .pluck();
  const next = sqlite
    .prepare<[string, number, number], string>(
      `
    ${seek} AND (position, created_at) > (?, ?) ORDER BY position, created_at LIMIT 1
  `,
    )
    .pluck();
  const tie = sqlite
    .prepare<[string, number, number, string], string>(
      `
    ${seek} AND position = ? AND created_at = ? AND id <> ? LIMIT 1
  `,
    )
    .pluck();

  return function projectDelta(
    tx: DbLike,
    user: string,
    selection: DatabaseSelection,
    scope: ReturnType<typeof selectionAccess>,
    key: [string, string],
    baseline: DeltaHead,
    databases: string[],
    now: number,
    digestAt: number,
  ) {
    const source = selection.databaseId;
    const journalEvents = journal.since(baseline.journal, [...new Set([source, ...databases])]);
    if (!journalEvents?.length) return;
    const events = journalEvents.filter((event): event is DatabaseEvent & { rowId: string } => event.rowId !== null);
    if (events.length !== journalEvents.length) return;
    // Rows that only a filter or a condition names are in no row's links: one that is changed or restored has the whole copy compared.
    let views = databases.length ? listViews(tx, source, selection.owner) : [];
    // As in the projection: a placement whose views were never saved shows the first one of the database.
    if (databases.length && selection.owner && !views.length) views = listViews(tx, source, null, 1);
    const named = new Set(views.flatMap((view) => viewFilters(view.config).flatMap((f) => f.rowIds ?? [])));
    const conditions = databases.length ? [...conditionsOf(storedPresentation(tx, source).document), ...optionConditions(listProperties(tx, source))] : [];
    for (const { isAnyOf } of conditions) for (const id of isAnyOf) named.add(id);
    // The page the views lie on, for "this page".
    if (selection.owner) named.add(selection.owner.pageId);
    if (named.size && events.some((event) => named.has(event.rowId))) return;
    const sourceEvents = events.filter((event) => event.databaseId === source);
    const changed = new Set(sourceEvents.map((event) => event.rowId));
    const affected = new Set(changed);
    if (affected.size > MAX_DELTA_ROWS) return;
    const changedKeys = [...changed].map(rowKey);
    const oldSources = new Map(index.some(key, changedKeys).map((frame) => [frame.rowId!, frame]));
    const editedLinks = new Map<string, Set<string>>();
    const targets = new Map<string, Set<string>>();
    function affectTarget(databaseId: string, target: string) {
      let ids = targets.get(databaseId);
      if (!ids) targets.set(databaseId, (ids = new Set()));
      ids.add(target);
    }
    const readable = new Set(databases);
    for (const event of events) if (readable.has(event.databaseId)) affectTarget(event.databaseId, event.rowId);
    if (changed.size && databases.length) {
      const forward = journal.forward(source, [...changed], databases);
      if (!forward) return;
      for (const { source, databaseId, target } of forward) {
        let links = editedLinks.get(source);
        if (!links) editedLinks.set(source, (links = new Set()));
        links.add(relatedKey(databaseId, target));
      }

      const topologyChanged = new Set<string>();
      for (const id of changed) {
        const old = new Set((oldSources.get(id) && frameDelta(oldSources.get(id)!)?.links) ?? []);
        const current = editedLinks.get(id) ?? new Set<string>();
        for (const link of old) if (!current.has(link)) topologyChanged.add(link);
        for (const link of current) if (!old.has(link)) topologyChanged.add(link);
      }
      for (const link of topologyChanged) {
        const [, databaseId, target] = JSON.parse(link) as [string, string, string];
        affectTarget(databaseId, target);
      }
    }
    for (const [database, ids] of targets) {
      if (!journal.addReaders(source, database, [...ids], affected)) return;
    }

    const after = new Map<string, string | null>();
    let sourceCount = baseline.sourceCount;
    const reordered = sourceEvents.some((event) => event.orderChanged);
    if (reordered) {
      // The old and new successors are the only unedited frames whose
      // predecessor can change. Edits to order may also add or remove a row.
      const current = currentRows.all(JSON.stringify([...changed]), source);
      sourceCount += current.length - oldSources.size;
      if (sourceCount > MAX_ROWS) return;
      for (const id of index.successors(key, [...changed])) affected.add(id);
      for (const { id, position, created } of current) {
        if (tie.get(source, position, created, id) !== undefined) return;
        const successor = next.get(source, position, created);
        if (successor !== undefined) affected.add(successor);
      }
    }
    if (affected.size > MAX_DELTA_ROWS) return;

    const before = new Map(index.some(key, [...affected].map(rowKey)).map((frame) => [frame.key, frame]));
    if ([...before.values()].some((frame) => !frame.delta)) return;
    if (reordered) {
      for (const { id, position, created } of currentRows.all(JSON.stringify([...affected]), source)) {
        after.set(id, previous.get(source, position, created) ?? null);
      }
    } else {
      for (const id of affected) {
        const frame = before.get(rowKey(id));
        if (!frame) return;
        after.set(id, frame.after);
      }
    }
    let projected: ReturnType<typeof projectDatabase>;
    try {
      projected = projectDatabase(tx, user, selection, scope, now, digestAt, { after, relatedSchemas: baseline.relatedSchemas });
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 413) return;
      throw error;
    }
    if (!projected.bounded) return;
    if (projected.sourceDetails.size !== after.size) return;
    let relationValues = baseline.relationValues;
    for (const id of affected) {
      const old = before.get(rowKey(id));
      const previous = old && frameDelta(old);
      const current = projected.sourceDetails.get(id);
      const expected = changed.has(id) ? [...(editedLinks.get(id) ?? [])].sort() : (previous?.links ?? []);
      if (JSON.stringify(expected) !== JSON.stringify(current?.links ?? [])) return;
      relationValues += (current?.references ?? 0) - (previous?.references ?? 0);
    }
    if (relationValues > MAX_RELATION_VALUES) return;

    const dependencyKeys = [...targets].flatMap(([databaseId, ids]) => [...ids].map((id) => relatedKey(databaseId, id)));
    const relatedFrames = projected.frames.filter((frame) => frame.type === "relatedRow");
    const relatedKeys = new Set(relatedFrames.map((frame) => relatedKey(frame.databaseId, frame.raw.id)));
    for (const frame of index.some(key, [...new Set([...dependencyKeys, ...relatedKeys])])) before.set(frame.key, frame);

    for (const frame of relatedFrames) {
      const old = before.get(relatedKey(frame.databaseId, frame.raw.id));
      // Matching dependency fields prove that the local slice has the inputs
      // published by the union of readers in the applied projection.
      if (!old || frameDelta(old)?.shape !== projected.relatedDetails.get(frame.raw.id)?.shape) return;
    }
    for (const id of dependencyKeys) if (before.has(id) && !relatedKeys.has(id)) return;

    let inputBytes = baseline.inputBytes;
    for (const event of events) {
      if (event.databaseId === source) inputBytes += event.inputBytesDelta;
      if (relatedKeys.has(relatedKey(event.databaseId, event.rowId))) inputBytes += event.inputBytesDelta;
    }
    if (inputBytes > MAX_BYTES) return;

    const removed = [...before.keys()]
      .filter((id) => id.startsWith('["row",') && !after.has(before.get(id)!.rowId!))
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return {
      projection: { ...projected, frames: [...relatedFrames, ...projected.frames.filter((frame) => frame.type === "row")] },
      before,
      removed,
      delta: { ...baseline, inputBytes, sourceCount, relationValues },
    };
  };
}

/** Not with a part of a related database: which of its columns' settings are sent then depends on all rows that are named. */
export function canSlice(selection: DatabaseSelection, saved: { locale: string; timeZone: string; permissions: Iterable<[string, boolean | string]> }) {
  if ([...saved.permissions].some(([, grants]) => typeof grants === "string")) return false;
  return !selection.rowId && saved.locale === currentLocale() && saved.timeZone === new Intl.DateTimeFormat().resolvedOptions().timeZone;
}
