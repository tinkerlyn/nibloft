import {
  canControl,
  isKnownSection,
  type PresentationDocument,
  type PresentationSection,
  type PresentationState,
  type ShowWhen,
} from "@nibloft/shared/presentation";
import { atLeast, t, type DatabaseProperty } from "@nibloft/shared";
import { and, eq, inArray } from "drizzle-orm";
import { listProperties, liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databasePresentations, databaseViews, pages, users } from "./db/schema.js";
import { HttpError } from "./http.js";
import { getPageRole, pageReader } from "./permissions.js";
import { assertChoosablePeople } from "./person-cells.js";
import { requireDatabase, requireRow } from "./row-creation.js";
import { knownUserIds } from "./users.js";

/**
 * How the pages of a database's rows are arranged (docs/TRACKER_CONTRACTS.md, "The presentation document"). The browser's
 * route, the device's frame and command, and live events all come here, so that one function decides what of the document
 * somebody gets, and one checks what is saved.
 */

const NONE = { version: 0, document: null };

/** The document as it is stored. Only for the server's own use: a reader gets `presentationFor`. */
export function storedPresentation(db: DbLike, databaseId: string): { version: number; document: PresentationDocument | null } {
  return (
    db
      .select({ version: databasePresentations.version, document: databasePresentations.document })
      .from(databasePresentations)
      .where(eq(databasePresentations.databaseId, databaseId))
      .get() ?? NONE
  );
}

/**
 * What of a database's document a person gets, who may read the database (`whole`) or only some of its rows. Whether they
 * may read any of it is the caller's to check. `stored`: another state than the present one.
 */
export function presentationFor(
  db: DbLike,
  userId: string,
  databaseId: string,
  whole: boolean,
  stored = storedPresentation(db, databaseId),
): PresentationState {
  if (whole) return stored;
  return { version: null, document: stored.document && narrowed(db, userId, listProperties(db, databaseId), stored.document) };
}

export const readsWhole = (db: DbLike, userId: string, databaseId: string) => atLeast(getPageRole(db, userId, databaseId), "viewer");

/** For readers of the database, or of the row named. Everything else is answered like a database that doesn't exist. */
export function readPresentation(db: DbLike, userId: string, databaseId: string, rowId?: string): PresentationState {
  const whole = readsWhole(db, userId, databaseId);
  if (whole || !rowId) requireDatabase(db, userId, databaseId, "viewer");
  else requireRow(db, userId, databaseId, rowId, "viewer");
  return presentationFor(db, userId, databaseId, whole);
}

const sectionsOf = (document: PresentationDocument) =>
  document.layouts.flatMap((layout) => layout.tabs.flatMap((tab) => [...tab.main, ...tab.side])).filter(isKnownSection);
const conditionsOf = (document: PresentationDocument) =>
  [...Object.values(document.properties), ...document.layouts.map((layout) => layout.when), ...sectionsOf(document).map((section) => section.when)].filter(
    (when) => when !== undefined,
  );

/**
 * The document without what somebody who can't read the whole database must not learn: rows they can't read, people they
 * don't know, databases they can't open, and the layouts, sections and columns that then depend on nothing they can read.
 * Nothing says that something was left out, so a document of which nothing remains is none.
 */
function narrowed(db: DbLike, userId: string, properties: DatabaseProperty[], document: PresentationDocument): PresentationDocument | null {
  const types = new Map(properties.map((property) => [property.id, property.type]));
  const conditions = conditionsOf(document);
  const valuesFor = (type: string) => conditions.filter((when) => types.get(when.propertyId) === type).flatMap((when) => when.isAnyOf);
  const databases = sectionsOf(document).flatMap((section) => (section.kind === "view" ? [section.databaseId] : []));
  const readable = pageReader(db, userId, new Set([...valuesFor("relation"), ...databases]));
  const people = valuesFor("person").length ? knownTo(db, userId) : null;

  /** The condition as they get it, undefined when its column can't control anything (it then counts as met), null when they can't read any of it. */
  const visible = (when: ShowWhen): ShowWhen | undefined | null => {
    const type = types.get(when.propertyId);
    if (type === undefined || !canControl(type)) return undefined;
    const isAnyOf = when.isAnyOf.filter((id) => (type === "relation" ? readable(id) : type === "person" ? !people || people.has(id) : true));
    return isAnyOf.length ? { ...when, isAnyOf } : null;
  };
  /** The same thing with its narrowed condition, or nothing. */
  const conditioned = <T extends { when?: ShowWhen }>({ when, ...rest }: T): T[] => {
    const seen = when && visible(when);
    return seen === null ? [] : [{ ...rest, ...(seen && { when: seen }) } as T];
  };

  const conditional = Object.entries(document.properties).map(([id, when]) => [id, visible(when)] as const);
  const leftOut = new Set(conditional.flatMap(([id, when]) => (when === null ? [id] : [])));
  const shown = (id: string) => types.has(id) && !leftOut.has(id);
  const narrowSection = (section: PresentationSection): PresentationSection[] => {
    if (!isKnownSection(section)) return [];
    if (section.kind === "view" && !readable(section.databaseId)) return [];
    if (section.kind === "properties") {
      const items = section.items.filter((item) => shown(item.propertyId));
      if (section.items.length && !items.length) return [];
      return conditioned({ ...section, items });
    }
    return conditioned(section);
  };

  const layouts: PresentationDocument["layouts"] = [];
  let always = false;
  for (const layout of document.layouts) {
    // A layout whose column is gone is used for every row: the ones after it never are.
    if (always) break;
    const tabs = layout.tabs.flatMap((tab) => {
      const main = tab.main.flatMap(narrowSection);
      const side = tab.side.flatMap(narrowSection);
      return tab.main.length + tab.side.length && !(main.length + side.length) ? [] : [{ ...tab, main, side }];
    });
    if (!tabs.length) continue;
    const [kept] = conditioned({ ...layout, tabs, ...(layout.header && { header: { ...layout.header, pinned: layout.header.pinned.filter(shown) } }) });
    if (!kept) continue;
    if (layout.when && !kept.when) {
      always = true;
      const other = layouts.findIndex((earlier) => !earlier.when);
      if (other >= 0) layouts.splice(other, 1);
    }
    layouts.push(kept);
  }
  const kept = Object.fromEntries(conditional.flatMap(([id, when]) => (when && types.has(id) ? [[id, when]] : [])));
  return layouts.length || Object.keys(kept).length ? { ...document, layouts, properties: kept } : null;
}

function knownTo(db: DbLike, userId: string) {
  const user = db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).get();
  return user ? knownUserIds(db, user) : new Set<string>();
}

type Reference = ["column" | "conditional" | "controls", string] | ["value", string, string] | ["view", string, string];

/** Everything in the database that a document names. */
function referencesOf(document: PresentationDocument): Map<string, Reference> {
  const found = new Map<string, Reference>();
  const add = (reference: Reference) => found.set(JSON.stringify(reference), reference);
  for (const id of Object.keys(document.properties)) add(["conditional", id]);
  for (const when of conditionsOf(document)) {
    add(["controls", when.propertyId]);
    for (const value of when.isAnyOf) add(["value", when.propertyId, value]);
  }
  for (const layout of document.layouts) for (const id of layout.header?.pinned ?? []) add(["column", id]);
  for (const section of sectionsOf(document)) {
    if (section.kind === "properties") for (const { propertyId } of section.items) add(["column", propertyId]);
    if (section.kind === "view") add(["view", section.databaseId, section.viewId]);
  }
  return found;
}

/**
 * Refuses a document that names what this database doesn't have, or what the person can't read: both in the same words. What
 * the stored document names already isn't judged: a column or project deleted since stays in it, and it must still save.
 */
function checkReferences(db: DbLike, userId: string, databaseId: string, document: PresentationDocument, stored: PresentationDocument | null) {
  const refuse = () => new HttpError(400, "bad_presentation", t("error.presentationReference"));
  const known = stored ? referencesOf(stored) : new Map<string, Reference>();
  const added = [...referencesOf(document)].flatMap(([key, reference]) => (known.has(key) ? [] : [reference]));
  if (!added.length) return;
  const properties = listProperties(db, databaseId);
  const byId = new Map(properties.map((property) => [property.id, property]));
  const values = new Map<string, string[]>();
  for (const reference of added) {
    const [kind, id] = reference;
    const property = byId.get(id);
    if (kind === "view") {
      if (!canShowView(db, userId, id, reference[2])) throw refuse();
    } else if (kind === "value") {
      const list = values.get(id);
      if (list) list.push(reference[2]);
      else values.set(id, [reference[2]]);
    } else if (!property || (kind === "controls" && !canControl(property.type)) || (kind === "conditional" && property.type === "title")) throw refuse();
  }
  for (const [id, ids] of values) {
    const property = byId.get(id);
    if (!property) throw refuse();
    if (property.type === "checkbox") {
      if (ids.some((value) => value !== "true" && value !== "false")) throw refuse();
    } else if (property.type === "person") {
      for (let i = 0; i < ids.length; i += 100) assertChoosablePeople(db, userId, databaseId, [property], { [id]: ids.slice(i, i + 100) }, null);
    } else if (property.type === "relation") {
      const target = property.config.databaseId;
      const live = target
        ? db
            .select({ id: pages.id })
            .from(pages)
            .where(and(inArray(pages.id, ids), liveRowOf(target)))
            .all()
        : [];
      const readable = pageReader(db, userId, ids);
      if (live.length !== ids.length || !ids.every(readable)) throw refuse();
    } else if (ids.some((value) => !property.config.options?.some((option) => option.id === value))) throw refuse();
  }
}

function canShowView(db: DbLike, userId: string, databaseId: string, viewId: string): boolean {
  if (!readsWhole(db, userId, databaseId)) return false;
  const view = db
    .select({ hostId: databaseViews.ownerPageId })
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), eq(databaseViews.databaseId, databaseId)))
    .get();
  return !!view && (!view.hostId || readsWhole(db, userId, view.hostId));
}

/**
 * Saves the document in the caller's transaction, for people who may change the database's structure. `baseVersion`: the one
 * it was made from; another one stored means that somebody saved in between, and nothing is written.
 */
export function savePresentation(
  db: DbLike,
  userId: string,
  databaseId: string,
  input: { baseVersion: number; document: PresentationDocument | null },
): PresentationState {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const stored = storedPresentation(db, databaseId);
  if (stored.version !== input.baseVersion) throw new HttpError(409, "presentation_changed", t("error.presentationChanged"), { version: stored.version });
  if (input.document) checkReferences(db, userId, databaseId, input.document, stored.document);
  const next = { version: stored.version + 1, document: input.document, changedBy: userId, changedAt: new Date() };
  db.insert(databasePresentations)
    .values({ databaseId, ...next })
    .onConflictDoUpdate({ target: databasePresentations.databaseId, set: next })
    .run();
  return { version: next.version, document: next.document };
}

/** The databases whose views stand on the pages of this one's rows. */
export function databasesShownIn(db: DbLike, databaseId: string): string[] {
  const { document } = storedPresentation(db, databaseId);
  return document ? sectionsOf(document).flatMap((section) => (section.kind === "view" ? [section.databaseId] : [])) : [];
}

/** The document of a copied database, its ids replaced by `remap`. The copy starts its own versions, and "standard" isn't copied. */
export function copyPresentation(
  db: DbLike,
  userId: string,
  sourceId: string,
  targetId: string,
  remap: (document: PresentationDocument) => PresentationDocument,
) {
  const { document } = storedPresentation(db, sourceId);
  if (!document) return;
  db.insert(databasePresentations)
    .values({ databaseId: targetId, version: 1, document: remap(document), changedBy: userId, changedAt: new Date() })
    .run();
}
