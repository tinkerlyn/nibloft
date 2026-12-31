import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { atLeast, hasOptions, type DatabaseProperty, type PageRole, type SelectOption } from "@nibloft/shared";
import {
  ACTIVITY_FILTERS,
  ACTIVITY_PAGE_SIZE,
  type ActivityCell,
  type ActivityChange,
  type ActivityEntry,
  type ActivityFilter,
  type ActivityPage,
  type ActivityPerson,
  type ActivityValue,
} from "@nibloft/shared/activity";
import type { CellChange, RecordedChange } from "@nibloft/shared/row-events";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { commentTexts, listComments, type CommentRow } from "./comments.js";
import { canReadAs, listProperties, readableColumns, type CanRead } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { apiTokens, automations, databaseProperties, pages, rowChanges, users } from "./db/schema.js";
import { agentFor } from "./history.js";
import { HttpError, notFound } from "./http.js";
import { itemMarks } from "./item-links.js";
import { narrowedToRow } from "./narrowing.js";
import { entranceOf, getPageRole, historyStart, historyStarts, mayNameTokens, pageReader, requirePageRole } from "./permissions.js";
import { deletedComment, readRecordedLine } from "./row-change-log.js";
import { isLongText, kindNumber, operationText } from "./row-changes.js";
import { avatarUrl } from "./users.js";

/**
 * The activity list of a row, made for one reader from what is there already: the change record, the comments and the versions
 * of the text. Nobody gets a line of the record as it is. Three questions are asked of each (docs/TRACKER_CONTRACTS.md, "The
 * activity list"): may they read the row, is it from a time they may see, and may they see each value. What they may not is left
 * out, an entry with nothing left isn't sent, and nothing says so: the pages are counted after that, and a cursor or an id
 * comes from an entry that was sent and holds no number of the record.
 */

export const activityQuery = z.object({
  filter: z.enum(ACTIVITY_FILTERS).default("all"),
  cursor: z.string().min(1).max(200).optional(),
});

/** Of the rows that one operation linked or unlinked. The others the reader may see are counted. */
const MOST_NAMED = 20;
const EXCERPT = 280;
const HOUR = 3_600_000;
/** How many lines are looked at together. */
const PORTION = 100;
/** After so many, others get their answers first. There can be any number of lines that aren't for a reader before one that is. */
const AT_A_STRETCH = 1000;

type Version = { id: string; at: number; authors: string[]; restored: number | null; agent: string | null };
type Comment = Pick<CommentRow, "id" | "threadId" | "authorId" | "body" | "format"> & { at: number };
type Line = { id: number; at: number; kind: number };
type TextEdit = { at: number; person: string; agent: string | null; restored: boolean; key: string };
/** Where something stands in the list, before anybody has asked whether it is for this reader. */
type Place = { at: number } & ({ line: Line } | { comment: Comment } | { text: TextEdit });

/** Says nothing about what it is made from: the numbers of lines would tell how much happened in between, here and elsewhere. */
const opaque = (...of: (string | number)[]) => createHash("sha256").update(of.join("\n")).digest("base64url").slice(0, 22);
const cursorOf = ({ at, id }: ActivityEntry) => Buffer.from(`${Date.parse(at)}:${id}`).toString("base64url");
function readCursor(cursor: string) {
  const [at, id] = Buffer.from(cursor, "base64url").toString().split(":");
  if (!at || !id || !Number.isSafeInteger(Number(at))) throw new HttpError(400, "validation", "cursor");
  return { at: Number(at), id };
}

interface Asked {
  filter?: ActivityFilter;
  cursor?: string;
  pluginName?: (id: string) => string | null;
}

/** What this person may see of the row at this moment. */
function openFor(db: DbLike, userId: string, rowId: string, pluginName: For["pluginName"]) {
  const { page, role } = requirePageRole(db, userId, rowId, "viewer");
  if (page.kind !== "row" || !page.parentId) throw notFound();
  const start = historyStart(db, userId, rowId);
  if (start === null) throw notFound();
  return { template: page.template, start, reader: entryReader(db, { userId, rowId, databaseId: page.parentId, role, start, pluginName }) };
}

export async function listActivity(db: DbLike, userId: string, rowId: string, asked: Asked = {}): Promise<ActivityPage> {
  const { filter = "all", cursor, pluginName = () => null } = asked;
  const { template, start, ...opened } = openFor(db, userId, rowId, pluginName);
  let { reader } = opened;
  if (template) return { entries: [], next: null, unrecorded: false };

  const lines = linesOf(db, rowId, start).filter(({ kind }) => filter === "all" || (kind === kindNumber("comment.deleted")) === (filter === "comments"));
  const texts = filter === "comments" ? [] : textEdits(versionsOf(db, userId, rowId), start);
  const comments = filter === "changes" ? [] : commentsOf(db, userId, rowId);
  // Of the same moment: what was done to the row first, then the newer line.
  const places: Place[] = [
    ...lines.map((line) => ({ at: line.at, line })),
    ...comments.map((comment) => ({ at: comment.at, comment })),
    ...texts.map((text) => ({ at: text.at, text })),
  ].sort((a, b) => b.at - a.at);

  const entries: ActivityEntry[] = [];
  const from = cursor === undefined ? null : readCursor(cursor);
  // Those of the cursor's moment are looked at again: it names one of them.
  let next = from ? places.findIndex(({ at }) => at <= from.at) : 0;
  let after = from && places[next]?.at === from.at ? from : null;
  let looked = 0;
  while (next >= 0 && next < places.length && entries.length <= ACTIVITY_PAGE_SIZE) {
    // To stop here instead would tell a reader how much there is that isn't for them.
    if (looked >= AT_A_STRETCH) {
      looked = 0;
      await setImmediate();
      // Meanwhile their access may have changed.
      const now = openFor(db, userId, rowId, pluginName);
      if (now.start !== start) return listActivity(db, userId, rowId, asked);
      reader = now.reader;
    }
    let portion = places.slice(next, next + PORTION);
    if (after) {
      const moment = places.slice(next).findIndex(({ at }) => at < after!.at);
      portion = places.slice(next, moment < 0 ? undefined : next + moment);
    }
    next += portion.length;
    looked += portion.length;
    const found = reader(portion);
    // Without it, all of its moment were there before.
    entries.push(...(after ? found.slice(found.findIndex(({ id }) => id === after!.id) + 1 || found.length) : found));
    after = null;
  }
  const more = entries.length > ACTIVITY_PAGE_SIZE;
  const shown = entries.slice(0, ACTIVITY_PAGE_SIZE);
  return {
    entries: shown,
    next: more ? cursorOf(shown.at(-1)!) : null,
    // For who may see all of the row's past only. Its first line has no cells, so it is never left out for them: that it is
    // missing says that it isn't there.
    unrecorded: !more && filter !== "comments" && start === 0 && !lines.some(({ kind }) => kind === kindNumber("row.created")),
  };
}

const linesOf = (db: DbLike, rowId: string, start: number) =>
  db.all<Line>(sql`SELECT id, at, kind FROM row_changes WHERE row_id = ${rowId} AND at >= ${start} ORDER BY at DESC, id DESC`);

const commentsOf = (db: DbLike, userId: string, rowId: string) =>
  listComments(db, { userId, page: rowId, order: "newest" }).map(({ row }): Comment => ({ ...row, at: row.createdAt.getTime() }));

/** Those of these comments that began their thread, or that begin it for a reader who isn't given what came before. */
const beginnings = (db: DbLike, { userId, start }: For, ids: string[]) =>
  new Set(
    db
      .all<{ id: string }>(
        sql`
    SELECT c.id FROM comments c WHERE c.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
      AND NOT EXISTS (SELECT 1 FROM comments e WHERE e.thread_id = c.thread_id AND (e.created_at, e.rowid) < (c.created_at, c.rowid)
        AND (e.created_at >= ${start} OR e.author_id = ${userId}))`,
      )
      .map(({ id }) => id),
  );

function versionsOf(db: DbLike, userId: string, rowId: string) {
  const names = mayNameTokens(db, userId, rowId);
  return db
    .all<Omit<Version, "authors"> & { authors: string }>(
      sql`
    SELECT id, created_at AS at, authors, restored_from AS restored, agent FROM page_snapshots WHERE page_id = ${rowId} ORDER BY created_at DESC, rowid DESC`,
    )
    .map((version): Version => {
      const authors = JSON.parse(version.authors) as string[];
      // Before the entries get their ids, from which a name could be guessed.
      return { ...version, authors, agent: agentFor(userId, names, { ...version, authors }) };
    });
}

/**
 * Who edited the text, once per person and hour, from its versions. A version says who edited since the one before it, so for
 * somebody whose past begins later, one counts only if the one before it is theirs to see too: else the edit may be older.
 */
function textEdits(versions: Version[], start: number): TextEdit[] {
  const edits = new Map<string, TextEdit>();
  versions.forEach(({ id, at, authors, restored, agent }, index) => {
    if (start > 0 && !((versions[index + 1]?.at ?? -1) >= start)) return;
    for (const person of authors) {
      const key = restored === null ? `${person} ${Math.floor(at / HOUR)} ${agent ?? ""}` : id;
      // The newest version of the hour comes first.
      if (!edits.has(key)) edits.set(key, { at, person, agent, restored: restored !== null, key });
    }
  });
  return [...edits.values()];
}

interface For {
  userId: string;
  rowId: string;
  databaseId: string;
  role: PageRole;
  start: number;
  pluginName: (id: string) => string | null;
}

/** Turns places of the list into what this reader gets of them. */
function entryReader(db: DbLike, reader: For) {
  const { rowId } = reader;
  const known = new Map<string, ActivityPerson | null>();
  const learn = (ids: Iterable<string | null>) => {
    const asked = [...new Set(ids)].filter((id): id is string => id !== null && !known.has(id));
    if (!asked.length) return;
    for (const id of asked) known.set(id, null);
    for (const user of db.select({ id: users.id, name: users.name, avatar: users.avatar }).from(users).where(inArray(users.id, asked)).all())
      known.set(user.id, { id: user.id, name: user.name, avatarUrl: avatarUrl(user) });
  };
  const person = (id: string | null) => (id === null ? null : (known.get(id) ?? null));
  let changes: ReturnType<typeof changeReader> | undefined;

  return (places: Place[]): ActivityEntry[] => {
    const lines = places.flatMap((place) => ("line" in place ? [place.line.id] : []));
    const entries = new Map(lines.length ? (changes ??= changeReader(db, reader, { learn, person }))(lines).map((entry) => [entry.line, entry.change]) : []);
    const said = places.flatMap((place) => ("comment" in place ? [place.comment] : []));
    const texts = new Map(commentTexts(db, reader.userId, said).map((text, i) => [said[i]!.id, text]));
    const first = said.length
      ? beginnings(
          db,
          reader,
          said.map(({ id }) => id),
        )
      : new Set<string>();
    learn(places.flatMap((place) => ("comment" in place ? [place.comment.authorId] : "text" in place ? [place.text.person] : [])));
    return places.flatMap((place): ActivityEntry[] => {
      if ("line" in place) {
        const change = entries.get(place.line.id);
        return change ? [change] : [];
      }
      const at = new Date(place.at).toISOString();
      if ("comment" in place) {
        const { id, threadId, authorId } = place.comment;
        const text = texts.get(id)!;
        return [
          { type: "comment", id, at, person: person(authorId), threadId, reply: !first.has(id), text: text.length > EXCERPT ? `${text.slice(0, EXCERPT)}…` : text },
        ];
      }
      const { key, agent, restored } = place.text;
      const by = person(place.text.person);
      return by ? [{ type: "text", id: opaque(rowId, key), at, person: by, agent, restored }] : [];
    });
  };
}

type People = { learn: (ids: Iterable<string | null>) => void; person: (id: string | null) => ActivityPerson | null };

function changeReader(db: DbLike, { userId, rowId, databaseId, role, start, pluginName }: For, { learn, person }: People) {
  const canRead = canReadAs(db, userId);
  /** They have a role on the database, not on some rows alone. */
  const whole = canRead.grants(databaseId) === true;
  const stored = new Map(listProperties(db, databaseId).map((property) => [property.id, property]));
  const sent = new Map(
    (whole
      ? readableColumns(db, databaseId, [...stored.values()], canRead)
      : narrowedToRow(db, userId, databaseId, rowId, role, { canRead, properties: [...stored.values()] }).properties
    ).map((property) => [property.id, property]),
  );
  const entrance = entranceOf(db, rowId, databaseId, start);
  const viaName = executorNames(db, { userId, rowId, pluginName }, sent);
  const elsewhere = new Map<string, boolean>();
  /** A column no database has any more. One that is there and isn't sent is not to be named, wherever it is. */
  const isGone = (id: string) => {
    if (stored.has(id)) return false;
    let there = elsewhere.get(id);
    if (there === undefined)
      elsewhere.set(id, (there = !!db.select({ id: databaseProperties.id }).from(databaseProperties).where(eq(databaseProperties.id, id)).get()));
    return !there;
  };
  /** The columns of a line that this reader may know of, with the cells as they are stored. */
  const cellsOf = (change: RecordedChange) =>
    Object.entries(change.cells ?? {}).flatMap(([id, cell]) => {
      const column = sent.get(id) ?? null;
      const [, , labels] = cell;
      // Who was sent a column that is gone, nobody knows. An old line of the net has no name for it.
      if (!column && !(whole && labels && isGone(id))) return [];
      // The server gives the numbers, and the number of a former project's key isn't for everybody.
      if (column?.type === "unique_id") return [];
      // Before the row entered their project, its cells weren't theirs to see.
      if (entrance && change.id === entrance.line && id !== entrance.column) return [];
      return [{ id, column, cell }];
    });

  return (ids: number[]): { line: number; change: ActivityChange }[] => {
    const lines = db
      .select()
      .from(rowChanges)
      .where(inArray(rowChanges.id, ids))
      .all()
      .flatMap((line) => {
        if (entrance && line.at === start && line.id < entrance.line) return [];
        const change = readRecordedLine(line);
        if (!change) return [];
        const comment = deletedComment(change);
        // Of a comment they weren't given, they aren't told that it was there.
        if (comment && comment.at < start && comment.author !== userId) return [];
        return [{ line, change, comment, cells: comment ? [] : cellsOf(change) }];
      });
    const rows = relatedRows(
      db,
      userId,
      lines.flatMap(({ cells }) => cells.flatMap(({ column, cell }) => (relatedTo(column, cell) === undefined ? [] : [cell[0], cell[1]]))),
    );
    learn(lines.flatMap(({ change, comment, cells }) => [change.actorId, ...(comment ? [comment.author] : []), ...cells.flatMap(({ column, cell }) => peopleIn(column, cell))]));

    return lines.flatMap(({ line, change, comment, cells }) => {
      const told = cells.flatMap(({ id, column, cell }): ActivityCell[] => {
        const what = readCell({ column, stored: stored.get(id), cell, at: line.at, whole, canRead, rows, person });
        if (!what) return [];
        const by = cell[2]?.by;
        const { decimals, currency } = column?.config ?? {};
        return [
          {
            propertyId: column ? id : null,
            name: column?.name ?? cell[2]!.column,
            type: column?.type ?? null,
            ...(decimals !== undefined || currency !== undefined ? { format: { decimals, currency } } : {}),
            change: what,
            // A name that is kept back reads the same whether the option was deleted or isn't for this reader.
            ...(by && (what.type !== "some" || by !== "option") ? { column: by } : {}),
          },
        ];
      });
      if (comment) told.push(whoseComment(person(comment.author)?.name ?? null));
      if (!told.length && change.kind === "row.changed") return [];
      // Columns in the database's order, deleted ones last.
      const order = [...stored.keys()];
      const rank = ({ propertyId }: ActivityCell) => (propertyId === null ? order.length : order.indexOf(propertyId));
      const { at, kind, source, actorId, executor } = change;
      return [
        {
          line: line.id,
          change: {
            type: "change" as const,
            id: opaque(rowId, operationText(line.operation), line.id),
            at: new Date(at).toISOString(),
            person: person(actorId),
            kind,
            source,
            via: executor && { type: executor.type, name: viaName(executor) },
            cells: told.sort((a, b) => rank(a) - rank(b)),
          },
        },
      ];
    });
  };
}

/** Whose comment was deleted, as a cell with that person taken out: every app draws the people in those. */
const whoseComment = (name: string | null): ActivityCell => ({
  propertyId: null,
  name: "",
  type: null,
  change: { type: "list", removed: [{ type: "person", name }], added: [], moreRemoved: 0, moreAdded: 0 },
});

/** The names of what carried changes out, for those this reader could look up themselves. A token's is told as in the versions of the page. */
function executorNames(db: DbLike, { userId, rowId, pluginName }: Pick<For, "userId" | "rowId" | "pluginName">, sent: ReadonlyMap<string, DatabaseProperty>) {
  const tokens = mayNameTokens(db, userId, rowId);
  const names = new Map<string, string | null>();
  const nameOf = (type: string, id: string): string | null => {
    switch (type) {
      case "token": {
        const found = db.select({ name: apiTokens.name, userId: apiTokens.userId }).from(apiTokens).where(eq(apiTokens.id, id)).get();
        return found && (tokens || found.userId === userId) ? found.name : null;
      }
      case "automation": {
        const found = db.select({ name: automations.name, databaseId: automations.databaseId }).from(automations).where(eq(automations.id, id)).get();
        return found && atLeast(getPageRole(db, userId, found.databaseId), "editor") ? found.name : null;
      }
      case "button":
        return sent.get(id)?.name ?? null;
      case "plugin":
        return pluginName(id);
      default:
        return null;
    }
  };
  return ({ type, id }: NonNullable<RecordedChange["executor"]>) => {
    if (id === null) return null;
    const key = `${type}:${id}`;
    if (!names.has(key)) names.set(key, nameOf(type, id) || null);
    return names.get(key)!;
  };
}

/** The database whose rows a cell names. Undefined: it names none. Null: it does, and nobody knows of which. */
function relatedTo(column: DatabaseProperty | null, [, , labels]: CellChange): string | null | undefined {
  if (labels?.databaseId) return labels.databaseId;
  return column?.type === "relation" ? (column.config.databaseId ?? null) : undefined;
}
const idsIn = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);

/** The accounts in a cell: the ids in a list that are neither of rows nor named beside it. */
function peopleIn(column: DatabaseProperty | null, cell: CellChange): string[] {
  const [was, is, labels] = cell;
  if (relatedTo(column, cell) !== undefined || (column && !labels && column.type !== "person")) return [];
  return [...idsIn(was), ...idsIn(is)].filter((id) => labels?.names?.[id] === undefined);
}

/** The rows that changes name: which the reader may open and since when, and which are there at all. */
function relatedRows(db: DbLike, userId: string, values: unknown[]) {
  const ids = new Set(values.flatMap(idsIn));
  if (!ids.size) return { readable: () => false, since: () => null, isGone: () => true, value: (): ActivityValue => ({ type: "row", id: null }) };
  const readable = pageReader(db, userId, ids);
  const live = new Set(
    db
      .all<{ id: string }>(sql`SELECT id FROM pages WHERE id IN (SELECT value FROM json_each(${JSON.stringify([...ids])})) AND deleted_at IS NULL`)
      .map(({ id }) => id),
  );
  const made = new Map<string, ActivityValue>();
  return {
    readable,
    since: historyStarts(db, userId),
    isGone: (id: string) => !live.has(id),
    value(id: string, all: readonly string[]): ActivityValue {
      const wanted = all.filter((one) => !made.has(one));
      if (wanted.length) {
        const marks = itemMarks(db, userId, wanted);
        for (const row of db
          .select({ id: pages.id, title: pages.title, icon: pages.icon, pageType: pages.pageType })
          .from(pages)
          .where(and(inArray(pages.id, wanted), eq(pages.kind, "row")))
          .all())
          made.set(row.id, { type: "row", ...row, key: marks[row.id]?.key ?? null });
      }
      return made.get(id) ?? { type: "row", id: null };
    },
  };
}

interface CellToRead {
  /** As the reader gets it. Null: it is gone, and they had the whole database. */
  column: DatabaseProperty | null;
  /** With all of its options. */
  stored: DatabaseProperty | undefined;
  cell: CellChange;
  /** When it changed. */
  at: number;
  whole: boolean;
  canRead: CanRead;
  rows: ReturnType<typeof relatedRows>;
  person: People["person"];
}

/** What is told of a cell. Null: nothing, as there is nothing in it for this reader. */
function readCell({ column, stored, cell, at, whole, canRead, rows, person }: CellToRead): ActivityCell["change"] | null {
  const [was, is, labels] = cell;
  const isList = Array.isArray(was) && Array.isArray(is);
  const related = relatedTo(column, cell);
  if (related !== undefined) {
    // A row that is gone says that there was one: only to who had all of them.
    const allOfThem = related !== null && canRead.grants(related) === true;
    const mayKnowGone = whole && allOfThem;
    // One that came to them later wasn't theirs to know of then: that it was linked is of its past, too.
    const isTheirs = (id: string) => rows.readable(id) && (allOfThem || (rows.since(id) ?? Infinity) <= at);
    const told = (value: unknown) => {
      const ids = idsIn(value).filter((id) => isTheirs(id) || (mayKnowGone && rows.isGone(id)));
      const first = ids.slice(0, MOST_NAMED);
      const open = first.filter(rows.readable);
      return {
        values: first.map((id): ActivityValue => (rows.readable(id) ? rows.value(id, open) : { type: "row", id: null })),
        more: ids.length - first.length,
      };
    };
    const [removed, added] = [told(was), told(is)];
    if (!removed.values.length && !added.values.length) return null;
    return { type: "list", removed: removed.values, added: added.values, moreRemoved: removed.more, moreAdded: added.more };
  }

  const options = new Map((column?.config.options ?? []).map((option) => [option.id, option]));
  const known = new Set((stored?.config.options ?? []).map((option) => option.id));
  /** "hidden": there is a value, and its name isn't for this reader or isn't known. */
  const read = (value: unknown, inList: boolean): ActivityValue | "hidden" => {
    if (typeof value === "string") {
      const then = labels?.names?.[value];
      if (then !== undefined && column?.type === "file") return { type: "file", name: then };
      const option = options.get(value);
      const isOption = then !== undefined || (!labels && known.has(value));
      if (option && isOption) return optionValue(option);
      if (then !== undefined) return whole && !known.has(value) ? optionValue({ name: then, color: "gray" }) : "hidden";
      if (inList) return peopleIn(column, cell).includes(value) ? { type: "person", name: person(value)?.name ?? null } : "hidden";
      // Without labels, the id of a deleted option looks like any text.
      if (isOption || (!labels && column && hasOptions(column.type))) return "hidden";
      return { type: "text", text: value };
    }
    if (typeof value === "number") return { type: "number", number: value };
    if (typeof value === "boolean") return { type: "checkbox", checked: value };
    if (value && typeof value === "object" && typeof (value as { start?: unknown }).start === "string") {
      const { start, end } = value as { start: string; end?: string | null };
      return { type: "date", start, end: end ?? null };
    }
    return "hidden";
  };
  if (isLongText(was) || isLongText(is)) return { type: "some" };
  if (isList) {
    const [removed, added] = [was, is].map((side) => side.map((entry) => read(entry, true)).filter((value) => value !== "hidden"));
    if (!removed!.length && !added!.length) return { type: "some" };
    return { type: "list", removed: removed!, added: added!, moreRemoved: 0, moreAdded: 0 };
  }
  const sides = [was, is].map((side) =>
    Array.isArray(side) ? side.map((entry) => read(entry, true)) : side === null || side === "" ? [] : [read(side, false)],
  );
  if (sides.flat().includes("hidden")) return { type: "some" };
  const [before, after] = sides as ActivityValue[][];
  // Between nothing and an empty text there is nothing to tell.
  return before!.length || after!.length ? { type: "value", before: before!, after: after! } : null;
}

const optionValue = ({ name, color, group }: Pick<SelectOption, "name" | "color" | "group">): ActivityValue => ({
  type: "option",
  option: { name, color, ...(group && { group }) },
});
