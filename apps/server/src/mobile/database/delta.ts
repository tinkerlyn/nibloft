import { createHash } from "node:crypto";
import { currentLocale, mobileDatabaseFrameKey, viewFilters, type MobileDatabaseFrame } from "@nibloft/shared";
import { conditionsOf } from "@nibloft/shared/narrow-database";
import { listProperties, listViews, namesOf, optionConditions } from "../../databases.js";
import type { Db, DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { storedPresentation } from "../../stored-presentation.js";
import type { databaseFrameIndex, DeltaHead, FrameDelta, IndexedFrame } from "./frame-index.js";
import { MAX_BYTES, MAX_RELATION_VALUES, MAX_ROWS } from "./limits.js";
import { NEEDS_LENGTH, projectDatabase, type DatabaseSelection, type FrameDetails, type SelectionAccess } from "./projection.js";
import { MAX_DELTA_ROWS, type DatabaseEvent, type databaseDeltaJournal } from "./revisions.js";

export const rowKey = (id: string) => JSON.stringify(["row", id]);
export const relatedKey = (databaseId: string, id: string) => JSON.stringify(["relatedRow", databaseId, id]);

/** What a row reads of the row that its link at this place leads to. */
const needsAt = (details: FrameDetails | undefined, link: number) =>
  details?.needs?.slice(link * NEEDS_LENGTH, (link + 1) * NEEDS_LENGTH) ?? "-".repeat(NEEDS_LENGTH);
const personKey = (id: string) => JSON.stringify(["person", id]);
/** Of a change as it is sent: what the index has of each frame. */
export const frameDigest = (json: string) => createHash("sha256").update(json).digest().subarray(0, 16);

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
    scope: SelectionAccess,
    key: [string, string],
    baseline: DeltaHead,
    databases: string[],
    now: number,
    digestAt: number,
  ) {
    const source = selection.databaseId;
    // From before people were counted.
    if (baseline.personRefs === undefined || !baseline.conditionPeople) return;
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
      projected = projectDatabase(tx, user, selection, scope, now, digestAt, {
        after,
        relatedSchemas: baseline.relatedSchemas,
        published: (databaseId, ids) =>
          new Map(
            index
              .some(
                key,
                ids.map((id) => relatedKey(databaseId, id)),
              )
              .map((frame) => [frame.rowId!, JSON.parse(frameDelta(frame)?.shape ?? "[]") as string[]]),
          ),
      });
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 413) return;
      throw error;
    }
    if (!projected.bounded) return;
    if (projected.sourceDetails.size !== after.size) return;
    // What isn't a row can change without an event: who may open a database that a section shows, or whom the reader knows.
    if (JSON.stringify(projected.conditionPeople) !== JSON.stringify(baseline.conditionPeople)) return;
    const settings = new Map(
      projected.frames
        .filter((frame) => frame.type === "schema" || frame.type === "view" || frame.type === "presentation")
        .map((frame) => [mobileDatabaseFrameKey(frame), frame]),
    );
    const known = index.some(key, [...settings.keys()]);
    if (known.length !== settings.size) return;
    for (const { key, digest } of known) if (!digest.equals(frameDigest(JSON.stringify({ op: "upsert", key, frame: settings.get(key) })))) return;

    let relationValues = baseline.relationValues;
    let personRefs = baseline.personRefs;
    /** Related rows of which not all readers are here, and one that is here reads something else than before. */
    const unsure = new Set<string>();
    const uses = new Map<string, number>();
    function countPeople(old: FrameDetails | undefined, current: FrameDetails | undefined) {
      personRefs += (current?.personRefs ?? 0) - (old?.personRefs ?? 0);
      for (const id of old?.people ?? []) uses.set(id, (uses.get(id) ?? 0) - 1);
      for (const id of current?.people ?? []) uses.set(id, (uses.get(id) ?? 0) + 1);
    }
    for (const id of affected) {
      const old = before.get(rowKey(id));
      const previous = old && frameDelta(old);
      const current = projected.sourceDetails.get(id);
      const expected = changed.has(id) ? [...(editedLinks.get(id) ?? [])].sort() : (previous?.links ?? []);
      if (JSON.stringify(expected) !== JSON.stringify(current?.links ?? [])) return;
      relationValues += (current?.references ?? 0) - (previous?.references ?? 0);
      // A link that came or went is no matter of this: all rows with a link to that row are here then.
      if (previous?.needs !== current?.needs || JSON.stringify(previous?.links) !== JSON.stringify(current?.links)) {
        const had = new Map(previous?.links?.map((link, i) => [link, needsAt(previous, i)]));
        for (const [i, link] of (current?.links ?? []).entries()) if (had.has(link) && had.get(link) !== needsAt(current, i)) unsure.add(link);
      }
      countPeople(previous, current);
    }
    if (relationValues > MAX_RELATION_VALUES) return;

    const dependencyKeys = new Set([...targets].flatMap(([databaseId, ids]) => [...ids].map((id) => relatedKey(databaseId, id))));
    const relatedFrames = projected.frames.filter((frame) => frame.type === "relatedRow");
    const relatedKeys = new Set(relatedFrames.map((frame) => relatedKey(frame.databaseId, frame.raw.id)));
    for (const frame of index.some(key, [...new Set([...dependencyKeys, ...relatedKeys])])) before.set(frame.key, frame);

    for (const frame of relatedFrames) {
      const old = before.get(relatedKey(frame.databaseId, frame.raw.id));
      const previous = old && frameDelta(old);
      const current = projected.relatedDetails.get(frame.raw.id);
      // Matching dependency fields prove that the local slice has the inputs
      // published by the union of readers in the applied projection. Fields that
      // none of its rows asked for are still those of the others, unless all
      // readers are here, or one of them asks for something else than before.
      if (!previous || previous.shape !== current?.shape) return;
      const link = relatedKey(frame.databaseId, frame.raw.id);
      if (projected.requested.has(frame.raw.id) && (dependencyKeys.has(link) || unsure.has(link))) return;
      countPeople(previous, current);
    }
    for (const id of dependencyKeys) if (before.has(id) && !relatedKeys.has(id)) return;
    if (personRefs > MAX_RELATION_VALUES) return;

    // A person whom no row named before comes with their name, and one whom none names any more goes. The names themselves are
    // the same: one that changed has another revision of the people, and never comes here.
    const recounted = [...uses].flatMap(([id, change]) => (change ? [id] : [])).sort();
    for (const frame of index.some(key, recounted.map(personKey))) before.set(frame.key, frame);
    const names = namesOf(tx, recounted);
    const people: MobileDatabaseFrame[] = [];
    const personDetails: (typeof projected)["personDetails"] = new Map();
    const gone: string[] = [];
    for (const id of recounted) {
      const old = before.get(personKey(id));
      const count = (old ? (frameDelta(old)?.uses ?? NaN) : 0) + uses.get(id)!;
      const name = names[id];
      if (!(count >= 0) || name === undefined) return;
      if (count) {
        people.push({ type: "person", id, name });
        personDetails.set(id, { uses: count });
      } else if (old) gone.push(old.key);
    }

    let inputBytes = baseline.inputBytes;
    for (const event of events) {
      if (event.databaseId === source) inputBytes += event.inputBytesDelta;
      if (relatedKeys.has(relatedKey(event.databaseId, event.rowId))) inputBytes += event.inputBytesDelta;
    }
    if (inputBytes > MAX_BYTES) return;

    const removed = [...before.keys()]
      .filter((id) => id.startsWith('["row",') && !after.has(before.get(id)!.rowId!))
      .concat(gone)
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return {
      projection: { ...projected, personDetails, frames: [...relatedFrames, ...people, ...projected.frames.filter((frame) => frame.type === "row")] },
      before,
      removed,
      delta: { ...baseline, inputBytes, sourceCount, relationValues, personRefs },
    };
  };
}

/** Not with a part of the database or of a related one: which columns and settings are sent then depends on all rows they read. */
export function canSlice(
  selection: DatabaseSelection,
  saved: { locale: string; timeZone: string; permissions: Iterable<[string, boolean | string]>; scope?: { grants?: string } },
) {
  if (saved.scope?.grants !== undefined) return false;
  if ([...saved.permissions].some(([, grants]) => typeof grants === "string")) return false;
  return !selection.rowId && saved.locale === currentLocale() && saved.timeZone === new Intl.DateTimeFormat().resolvedOptions().timeZone;
}
