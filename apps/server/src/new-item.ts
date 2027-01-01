import { atLeast, filterText, t, type CellValue, type DatabaseProperty, type PropertyType } from "@nibloft/shared";
import { hasNoField, leadingColumns, SIMILAR_MAX, type NewItemDatabase, type NewItemSettings, type NewItemTemplate, type SimilarItem } from "@nibloft/shared/new-item";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ProseMirrorNode } from "./collab.js";
import { withoutTokenScope } from "./api-tokens.js";
import { canReadAs, listProperties, listRowTemplates, listsOfOwnedRows, liveRowOf, liveRowsNamed, namedInFilters, namesOf, optionConditions, columnsAsSent, rowKeysFor, withProjects, type CanRead } from "./databases.js";
import { readPart } from "./database-part.js";
import type { DbLike } from "./db/index.js";
import { attachments, pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { knownTo, namedTargets } from "./narrowing.js";
import { getPageMeta } from "./pages.js";
import { accessColumnOf, databaseAccess, databasesWithProjectsOf, getPageChains, isTrashed, pageRolesForReaders, pageRolesFromChains, projectReaders } from "./permissions.js";
import { presentationFor } from "./presentations.js";
import { spaceOf } from "./property-meanings.js";
import { requireRowMaker, type RowMaker } from "./row-rights.js";
import { storedPresentation } from "./stored-presentation.js";
import { pickablePeople } from "./users.js";

/**
 * What the "New item" window asks for (docs/DATABASES.md, "New item from anywhere"). Everything here is for somebody who may
 * make rows in the database (`requireRowMaker`), and tells nothing of rows they can't read. The row itself is made like
 * any other, by POST /databases/:id/rows.
 */

/** The databases somebody may make rows in: as an editor, or in projects of theirs. Page templates aren't listed. */
export function newItemDatabases(db: DbLike, userId: string): NewItemDatabase[] {
  const ids = db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.kind, "database"), isNull(pages.deletedAt)))
    .all()
    .map(({ id }) => id);
  const chains = getPageChains(db, ids);
  const role = pageRolesFromChains(db, [userId], chains);
  const projects = new Set(databasesWithProjectsOf(db, userId));
  const found: NewItemDatabase[] = [];
  for (const id of ids) {
    const chain = chains.get(id);
    const page = chain?.[0];
    if (!page || isTrashed(chain) || chain.some((entry) => entry.template)) continue;
    const own = role(userId, id);
    const summary = { id, title: page.title, icon: page.icon, workspaceId: page.workspaceId };
    if (atLeast(own, "editor")) found.push(summary);
    else if (projects.has(id)) {
      const within = madeIn(db, userId, id);
      if (within) found.push({ ...summary, ...(!own && { partial: true as const }), createIn: [...within.projects] });
    }
  }
  return found;
}

/** In which projects somebody without the whole database may make rows. Nothing: in none. */
function madeIn(db: DbLike, userId: string, databaseId: string): RowMaker["within"] | undefined {
  try {
    return requireRowMaker(db, userId, databaseId).within;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 404) return undefined;
    throw error;
  }
}

/** Cells that a template may tell of: not those that are worked out, nor files, which come with their rows. */
const NOT_PRESET: readonly PropertyType[] = ["file", "button"];

/** A template's cells as this person is told of them: no option, person or row that they don't know of. */
function presetsOf(db: DbLike, userId: string, databaseId: string, properties: readonly DatabaseProperty[], owned: ReadonlySet<string>, canRead: CanRead, stored: Record<string, CellValue>) {
  const values: Record<string, CellValue> = {};
  let people: Set<string> | null | undefined;
  const knows = (id: string) => {
    if (people === undefined) people = knownTo(db, userId);
    return !people || people.has(id);
  };
  for (const property of properties) {
    const value = stored[property.id];
    if (value === undefined || value === null || value === "" || hasNoField(property) || NOT_PRESET.includes(property.type) || owned.has(property.id)) continue;
    const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" ? [value] : [];
    const kept = (keep: (id: string) => boolean) => {
      const left = ids.filter(keep);
      if (left.length) values[property.id] = Array.isArray(value) ? left : left[0]!;
    };
    const options = () => new Set(property.config.options?.map(({ id }) => id));
    if (property.type === "select" || property.type === "status" || property.type === "multi_select") {
      const sent = options();
      kept((id) => sent.has(id));
    } else if (property.type === "person") kept(knows);
    else if (property.type === "relation") {
      const related = property.config.databaseId;
      const readable = related ? ids.filter((id) => canRead.row(related, id)) : [];
      const live = new Set(readable.length ? db.select({ id: pages.id }).from(pages).where(liveRowsNamed(related!, readable)).all().map(({ id }) => id) : []);
      kept((id) => live.has(id));
    } else values[property.id] = value;
  }
  return values;
}

/** Everything the window needs of one database, without any of its rows. */
export function newItemSettings(db: DbLike, userId: string, databaseId: string): NewItemSettings {
  const { page: database, within } = requireRowMaker(db, userId, databaseId);
  const canRead = canReadAs(db, userId);
  // With a part of the database they are sent what their rows and projects make known, like on the page of one.
  const part = within?.access.kind === "part" ? readPart(db, userId, within.access, canRead) : null;
  // A rollup doesn't name a column that was left out (`namedTargets`): there are no rows to show a value for.
  const properties = part ? namedTargets(part.all, part.properties, {}) : columnsAsSent(db, userId, databaseId);
  const document = part ? part.document : presentationFor(db, userId, databaseId, null).document;

  let listed = listRowTemplates(db, databaseId);
  if (within) listed = withProjects(db, listed, within.column.id).filter(({ project }) => project && within.projects.has(project));
  const owned = new Set(listsOfOwnedRows(db, properties).map(({ id }) => id));
  const stored = new Map(
    listed.length
      ? db
          .select({ id: pages.id, pageType: pages.pageType, props: pages.props })
          .from(pages)
          .where(inArray(pages.id, listed.map(({ id }) => id)))
          .all()
          .map((row) => [row.id, row])
      : [],
  );
  const templates: NewItemTemplate[] = listed.map(({ id, title, icon }) => ({
    id,
    title,
    icon,
    pageType: stored.get(id)?.pageType ?? "document",
    values: presetsOf(db, userId, databaseId, properties, owned, canRead, (stored.get(id)?.props ?? {}) as Record<string, CellValue>),
  }));

  // The rows that templates name, like those that conditions name.
  const named = templates.flatMap(({ values }) =>
    properties.flatMap(({ id, type }) => (type === "relation" && Array.isArray(values[id]) ? [{ propertyId: id, isAnyOf: values[id] as string[] }] : [])),
  );
  // And the projects somebody chooses among.
  if (within) named.push({ propertyId: within.column.id, isAnyOf: [...within.projects] });
  const related = namedInFilters(db, properties, [], canRead, {}, undefined, [...optionConditions(properties), ...Object.values(document?.properties ?? {}), ...named]);
  const people = namesOf(
    db,
    templates.flatMap(({ values }) => properties.flatMap(({ id, type }) => (type === "person" ? ((values[id] ?? []) as string[]) : []))),
  );
  const accessColumn = accessColumnOf(db, databaseId);
  const leading = leadingColumns(
    { workspaceId: database.workspaceId, properties: listProperties(db, databaseId) },
    storedPresentation(db, databaseId).document,
    spaceOf(db),
    accessColumn,
  );
  // Whoever makes rows in some projects only has to choose among them: that column is their project.
  if (within) leading.project = within.column.id;
  const sent = new Set(properties.map(({ id }) => id));
  return {
    id: databaseId,
    title: database.title,
    icon: database.icon,
    workspaceId: database.workspaceId,
    properties,
    presentation: document,
    templates,
    defaultTemplateId: templates.some(({ id }) => id === database.defaultTemplateId) ? database.defaultTemplateId : null,
    related,
    people,
    leading: Object.fromEntries(Object.entries(leading).filter(([, id]) => sent.has(id))),
    ...(within && { createIn: [...within.projects], accessPropertyId: within.column.id }),
  };
}

/**
 * Whom to offer for a person column of an item that isn't there yet: people of their directory who could read it, through
 * the database or through the project it is to be in (`project`).
 */
export function newItemPeople(db: DbLike, user: Parameters<typeof pickablePeople>[1], databaseId: string, project?: string): { id: string; name: string }[] {
  const { page: database, within } = requireRowMaker(db, user.id, databaseId);
  const people = pickablePeople(db, user).map(({ id, name }) => ({ id, name }));
  const columnId = accessColumnOf(db, databaseId);
  const projects = columnId ? listProperties(db, databaseId).find(({ id }) => id === columnId)?.config.databaseId : undefined;
  // A project that isn't theirs to make items in is none: else the list would say who has it.
  const named = project && (!within || within.projects.has(project)) ? project : undefined;
  return withoutTokenScope(() => {
    const ids = people.map(({ id }) => id);
    const role = pageRolesForReaders(db, ids, [databaseId]);
    const shared = named && projects ? projectReaders(db, ids, projects, database.workspaceId) : undefined;
    return people.filter(({ id }) => id === user.id || atLeast(role(id, databaseId), "viewer") || !!shared?.get(id)?.has(named!));
  });
}

const words = (text: string) => [...new Set(filterText(text).split(/[^\p{L}\p{M}\p{N}]+/u))].filter((word) => word.length >= 3);
/** The same word, or one begun: "login" and "logins", or what is still being typed. */
const sameWord = (a: string, b: string) => a === b || (a.length >= 4 && b.startsWith(a)) || (b.length >= 4 && a.startsWith(b));

/** Up to three rows this person can read whose titles read like the one being written. */
export function similarItems(db: DbLike, userId: string, databaseId: string, title: string): SimilarItem[] {
  requireRowMaker(db, userId, databaseId);
  const access = databaseAccess(db, userId, databaseId);
  if (!access) throw notFound();
  const whole = filterText(title).trim();
  const typed = words(title);
  if (whole.length < 3) return [];
  const rows = db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, pageType: pages.pageType, updatedAt: pages.updatedAt })
    .from(pages)
    // With a part of the database: its rows that they can read, and no other.
    .where(access.kind === "whole" ? liveRowOf(databaseId) : liveRowsNamed(databaseId, access.rows.keys()))
    .all();
  const scored = rows.flatMap((row) => {
    const there = words(row.title);
    const shared = typed.filter((word) => there.some((other) => sameWord(word, other))).length;
    const contained = filterText(row.title).includes(whole);
    // Two words in common, or the only one there is, and at least half of what was typed.
    const alike = shared >= Math.min(2, typed.length) && shared > 0 && shared * 2 >= typed.length;
    return contained || alike ? [{ row, score: [Number(contained), shared / Math.max(1, typed.length), shared, row.updatedAt.getTime()] }] : [];
  });
  const best = scored
    .sort((a, b) => b.score.reduce((order, value, i) => order || value - a.score[i]!, 0))
    .slice(0, SIMILAR_MAX)
    .map(({ row }) => row);
  const keysOf = rowKeysFor(db, databaseId, canReadAs(db, userId), best.map(({ id }) => id));
  return best.map(({ id, title, icon, pageType }) => {
    const { key } = keysOf(id);
    return { id, title, icon, pageType: pageType ?? "document", ...(key && { key }) };
  });
}

/** Blocks for files that were added to a row's page: a picture shown, any other file as one to open. */
export function fileBlocks(db: DbLike, pageId: string, ids: readonly string[]): ProseMirrorNode[] {
  const page = getPageMeta(db, pageId);
  if (page?.kind !== "row" || !page.parentId) throw notFound();
  const found = new Map(
    db
      .select()
      .from(attachments)
      .where(and(eq(attachments.pageId, pageId), inArray(attachments.id, [...ids])))
      .all()
      .map((file) => [file.id, file]),
  );
  return ids.map((id) => {
    const file = found.get(id);
    if (!file) throw new HttpError(400, "unknown_file", t("error.unknownFile"));
    const url = `/api/attachments/${file.id}`;
    return file.mimeType.startsWith("image/")
      ? { type: "image", attrs: { src: url, alt: file.filename } }
      : { type: "fileAttachment", attrs: { url, name: file.filename, size: file.size, mimeType: file.mimeType } };
  });
}
