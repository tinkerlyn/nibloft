import { randomUUID } from "node:crypto";
import { atLeast, t, type PageRole } from "@nibloft/shared";
import { conditionsOf, sectionsOf } from "@nibloft/shared/narrow-database";
import { layoutSections, resolveLayout } from "@nibloft/shared/page-arrangement";
import type { DatabaseViewInfo, ViewOwner } from "@nibloft/shared";
import {
  canControl,
  isKnownSection,
  type PresentationDocument,
  type PresentationPreview,
  type PresentationSection,
  type PresentationState,
  type ViewSection,
} from "@nibloft/shared/presentation";
import { conditionOf } from "@nibloft/shared/show-when";
import { and, eq, sql } from "drizzle-orm";
import { conditionEffects, settleViews } from "./conditional-columns.js";
import { columnsAsSent, getRowPage, listProperties, toRow, toViewInfo } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databasePresentations, databaseViews } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { limitedKeys, narrowedToRow, searchKeysAgain } from "./narrowing.js";
import { checkConditionValues } from "./option-conditions.js";
import { databaseAccess, getPageRole, partialDatabases, requirePageRole } from "./permissions.js";
import { requireDatabase, requireRow } from "./row-creation.js";
import { storedPresentation } from "./stored-presentation.js";

/**
 * How the pages of a database's rows are arranged (docs/TRACKER_CONTRACTS.md, "The presentation document"). The browser's
 * route, the device's frame and command, and live events all come here, so that one function decides what of the document
 * somebody gets, and one checks what is saved.
 */

const isView = (section: PresentationSection): section is ViewSection => isKnownSection(section) && section.kind === "view";

const remembered = (ask: (databaseId: string) => boolean) => {
  const known = new Map<string, boolean>();
  return (databaseId: string) => {
    let opens = known.get(databaseId);
    if (opens === undefined) known.set(databaseId, (opens = ask(databaseId)));
    return opens;
  };
};
/** Whether somebody can open the whole of a database: asked once for each. One that is in the trash or gone is open to nobody. */
const openFor = (db: DbLike, userId: string) => remembered((databaseId) => readsWhole(db, userId, databaseId));
/** Whether views of a database are shown to somebody: also when they have only a part of it. */
export const opensPart = (db: DbLike, userId: string) =>
  remembered((databaseId) => {
    const access = databaseAccess(db, userId, databaseId);
    return !!access && (access.kind === "whole" || access.opens);
  });
export type Opens = ReturnType<typeof openFor>;

/** Without the sections that show a database they can't open, nor the tabs with nothing else. Nothing says that something is left out. */
function withoutClosed(document: PresentationDocument | null, opens: Opens): PresentationDocument | null {
  const told = (section: PresentationSection) => !isView(section) || opens(section.databaseId);
  if (!document || sectionsOf(document).every(told)) return document;
  return {
    ...document,
    layouts: document.layouts.map((layout) => {
      const tabs = layout.tabs.flatMap((tab) => {
        const [main, side] = [tab.main.filter(told), tab.side.filter(told)];
        return main.length + side.length || !(tab.main.length + tab.side.length) ? [{ ...tab, main, side }] : [];
      });
      return { ...layout, tabs: tabs.length ? tabs : [{ id: layout.tabs[0]!.id, name: "", main: [], side: [] }] };
    }),
  };
}

/**
 * A document as somebody saves it, with the sections of the stored one that they weren't told of: they didn't take them out. Each
 * comes after the nearest one that stood before it and is still there, in its tab, or in the one before when that was deleted.
 * With a layout that is gone, or for the standard page, they go too. Whoever isn't told of a section or tab may use its id for one
 * of theirs, knowing or not: theirs is saved as they made it, and the hidden one is still there, under a new id.
 */
function withClosed(stored: PresentationDocument | null, saved: PresentationDocument, opens: Opens): PresentationDocument {
  const told = withoutClosed(stored, opens);
  if (!stored || told === stored) return saved;
  const layouts = saved.layouts.map((layout) => {
    const was = stored.layouts.find(({ id }) => id === layout.id);
    if (!was) return layout;
    const taken = new Set(layoutSections(layout).map(({ id }) => id));
    const toldTabs = new Map(told!.layouts.find(({ id }) => id === layout.id)!.tabs.map((tab) => [tab.id, tab]));
    const tabs = layout.tabs.map((tab) => ({ ...tab, main: [...tab.main], side: [...tab.side] }));
    let last = 0;
    for (const old of was.tabs) {
      const hidden = (section: PresentationSection) => isView(section) && !opens(section.databaseId);
      const toldTab = toldTabs.get(old.id);
      const same = tabs.findIndex(({ id }) => id === old.id);
      let at = toldTab ? same : -1;
      if (at < 0 && [...old.main, ...old.side].some(hidden)) {
        // One they knew was deleted by them. Any other comes back.
        if (toldTab) at = last;
        else tabs.splice((at = Math.min(last + 1, tabs.length)), 0, { ...old, ...(same >= 0 && { id: randomUUID() }), main: [], side: [] });
      }
      if (at < 0) continue;
      // It stood for a layout with nothing for them, without its name.
      if (toldTab?.name === "" && at === same && !tabs[at]!.name) tabs[at]!.name = old.name;
      last = at;
      for (const column of ["main", "side"] as const) {
        const list = tabs[at]![column];
        let next = 0;
        for (const section of old[column]) {
          const found = hidden(section) ? -1 : list.findIndex(({ id }) => id === section.id);
          if (found >= 0) next = found + 1;
          else if (hidden(section)) {
            const { when, ...kept } = section as ViewSection;
            const rest = taken.has(kept.id) ? { ...kept, id: randomUUID() } : kept;
            // What a condition asks about can't have one itself, and now it may.
            list.splice(next++, 0, when && !conditionOf(saved, when.propertyId) ? { ...rest, when } : rest);
          }
        }
      }
    }
    return { ...layout, tabs };
  });
  return { ...saved, layouts };
}

/**
 * What of a database's document a person gets: all they can open of it, or with `row` what somebody gets who may read that row and has no
 * role on the database. Whether they may is the caller's to check. `stored`: another state than the present one. `opens`: of which
 * databases it may show views; the same for whoever reads the document and then saves it.
 */
export function presentationFor(
  db: DbLike,
  userId: string,
  databaseId: string,
  row: { id: string; role: PageRole } | null,
  stored = storedPresentation(db, databaseId),
  opens?: Opens,
): PresentationState {
  const { document } = stored;
  if (!row) return { version: stored.version, document: withoutClosed(document, opens ?? openFor(db, userId)) };
  return { version: null, document: document && narrowedToRow(db, userId, databaseId, row.id, row.role, { document, opens }).document };
}

export const readsWhole = (db: DbLike, userId: string, databaseId: string) => atLeast(getPageRole(db, userId, databaseId), "viewer");

/** For readers of the database, or of the row named. Everything else is answered like a database that doesn't exist. */
export function readPresentation(db: DbLike, userId: string, databaseId: string, rowId?: string, opens?: Opens): PresentationState {
  const part = rowId && !readsWhole(db, userId, databaseId) ? requireRow(db, userId, databaseId, rowId, "viewer") : null;
  if (!part) requireDatabase(db, userId, databaseId, "viewer");
  return presentationFor(db, userId, databaseId, part && { id: part.page.id, role: part.role }, undefined, opens);
}

/** The view a section shows, for somebody who gets that section on a page they can read. */
export interface ShownView {
  section: ViewSection;
  /** Undefined: it was deleted. */
  view: DatabaseViewInfo | undefined;
  /** Null: one of the database's own. */
  owner: ViewOwner | null;
}

/**
 * What a section on the page of a row shows of the database `databaseId`: for readers of the page whose layout, as they get it, has
 * that section. Everything else is answered like something that doesn't exist. Whether they may read the shown database is the
 * caller's to check.
 */
export function shownInSection(db: DbLike, userId: string, databaseId: string, at: { page: string; section: string }, opens?: Opens): ShownView {
  const { page } = requirePageRole(db, userId, at.page, "viewer");
  if (page.kind !== "row" || !page.parentId) throw notFound();
  const { document } = readPresentation(db, userId, page.parentId, page.id, opens);
  const isIt = (section: PresentationSection): section is ViewSection => isView(section) && section.id === at.section && section.databaseId === databaseId;
  let found = (document?.layouts ?? []).flatMap((layout) => layoutSections(layout).filter(isIt));
  if (found.length > 1) {
    // Layouts made through the API may have the same ids: that of the row is meant.
    const properties = listProperties(db, page.parentId);
    const row = getRowPage(db, page.parentId, page.id);
    const own = row && resolveLayout(document, properties, toRow(row, properties).values);
    const inOwn = own ? layoutSections(own).filter(isIt) : [];
    if (inOwn.length) found = inOwn;
  }
  const [section] = found;
  if (!section) throw notFound();
  const view = db
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, section.viewId), eq(databaseViews.databaseId, databaseId)))
    .get();
  // On another page, it may be one that not everybody here may know of.
  if (view?.ownerPageId && view.ownerPageId !== page.parentId) return { section, view: undefined, owner: null };
  return {
    section,
    view: view && toViewInfo(view),
    owner: view?.ownerPageId && view.ownerBlockId ? { pageId: view.ownerPageId, blockId: view.ownerBlockId } : null,
  };
}

/**
 * Views made for sections belong to the database whose pages they are on. One that no section shows any more is kept for a while, as
 * one whose block left its page (`purgeOrphanViews`): somebody may bring the section back.
 */
function settleSectionViews(db: DbLike, databaseId: string, document: PresentationDocument | null) {
  const shown = JSON.stringify(sectionsOf(document).flatMap((section) => (section.kind === "view" ? [section.viewId] : [])));
  const isShown = sql`${databaseViews.id} IN (SELECT value FROM json_each(${shown}))`;
  const own = eq(databaseViews.ownerPageId, databaseId);
  db.update(databaseViews)
    .set({ orphanedAt: null })
    .where(and(own, isShown, sql`${databaseViews.orphanedAt} IS NOT NULL`))
    .run();
  db.update(databaseViews)
    .set({ orphanedAt: Date.now() })
    .where(and(own, sql`NOT ${isShown}`, sql`${databaseViews.orphanedAt} IS NULL`))
    .run();
}

type Reference = ["within", string, string] | ["column" | "conditional" | "controls", string] | ["value", string, string] | ["view", string, string];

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
    if (section.kind === "view" && section.within) add(["within", section.databaseId, section.within]);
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
  const properties = columnsAsSent(db, userId, databaseId);
  const byId = new Map(properties.map((property) => [property.id, property]));
  const values = new Map<string, string[]>();
  for (const reference of added) {
    const [kind, id] = reference;
    const property = byId.get(id);
    if (kind === "view") {
      if (!canShowView(db, userId, id, reference[2], databaseId)) throw refuse();
    } else if (kind === "within") {
      if (!readsWhole(db, userId, id) || !namesRowsOf(db, id, reference[2], databaseId)) throw refuse();
    } else if (kind === "value") {
      const list = values.get(id);
      if (list) list.push(reference[2]);
      else values.set(id, [reference[2]]);
    } else if (!property || (kind === "controls" && !canControl(property.type)) || (kind === "conditional" && property.type === "title")) throw refuse();
  }
  for (const [id, ids] of values) {
    const property = byId.get(id);
    if (!property) throw refuse();
    checkConditionValues(db, userId, databaseId, property, ids, refuse);
  }
}

/** Whether a column of the database `shownId` is a relation to `databaseId`. */
const namesRowsOf = (db: DbLike, shownId: string, propertyId: string, databaseId: string) =>
  listProperties(db, shownId).some(({ id, type, config }) => id === propertyId && type === "relation" && config.databaseId === databaseId);

/** One of the database's own, or made for a section of the pages of `hostId`. Not one that lies on some other page: its name and filters are for the readers of that. */
function canShowView(db: DbLike, userId: string, databaseId: string, viewId: string, hostId: string): boolean {
  if (!readsWhole(db, userId, databaseId)) return false;
  const view = db
    .select({ hostId: databaseViews.ownerPageId })
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), eq(databaseViews.databaseId, databaseId)))
    .get();
  return !!view && (!view.hostId || view.hostId === hostId);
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
  opens: Opens = openFor(db, userId),
): PresentationState {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const stored = storedPresentation(db, databaseId);
  if (stored.version !== input.baseVersion) throw new HttpError(409, "presentation_changed", t("error.presentationChanged"), { version: stored.version });
  if (input.document) checkReferences(db, userId, databaseId, input.document, withoutClosed(stored.document, opens));
  const document = input.document && withClosed(stored.document, input.document, opens);
  const next = { version: stored.version + 1, document, changedBy: userId, changedAt: new Date() };
  const keys = () => [...limitedKeys(db, databaseId, listProperties(db, databaseId))].sort().join();
  const before = keys();
  db.insert(databasePresentations)
    .values({ databaseId, ...next })
    .onConflictDoUpdate({ target: databasePresentations.databaseId, set: next })
    .run();
  if (keys() !== before) searchKeysAgain(db, databaseId);
  settleViews(db, userId, databaseId, stored.document, next.document);
  settleSectionViews(db, databaseId, next.document);
  return { version: next.version, document: input.document };
}

/** What saving the document would do to the database's views. For those who may save it; changes nothing. */
export function previewPresentation(db: DbLike, userId: string, databaseId: string, document: PresentationDocument, opens: Opens = openFor(db, userId)): PresentationPreview {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const stored = storedPresentation(db, databaseId).document;
  checkReferences(db, userId, databaseId, document, withoutClosed(stored, opens));
  return { columns: conditionEffects(db, userId, databaseId, stored, document) };
}

/** The databases whose views stand on the pages of the rows, in a document as somebody gets it. */
export const databasesShownIn = (document: PresentationDocument | null): string[] =>
  sectionsOf(document).flatMap((section) => (section.kind === "view" ? [section.databaseId] : []));

/**
 * Of the databases that the layout of this one shows views of, those this person opens: that decides which sections they get, and
 * changes with their rights alone. None while access to a part is switched off.
 */
export function openSections(db: DbLike, userId: string, databaseId: string): string[] {
  if (!partialDatabases.on) return [];
  return [...new Set(databasesShownIn(storedPresentation(db, databaseId).document))].filter(opensPart(db, userId));
}

/**
 * The document of a copied database, its ids replaced by `remap`. The copy starts its own versions, and "standard" isn't copied. A
 * section stays behind that shows a database the person can't open, or rows that name a page of the original: no row names one of the copy.
 */
export function copyPresentation(
  db: DbLike,
  userId: string,
  sourceId: string,
  targetId: string,
  remap: (document: PresentationDocument) => PresentationDocument,
) {
  const told = withoutClosed(storedPresentation(db, sourceId).document, openFor(db, userId));
  if (!told) return;
  const copy = remap(told);
  const stays = (section: PresentationSection) => !isView(section) || !section.within || namesRowsOf(db, section.databaseId, section.within, targetId);
  const document = {
    ...copy,
    layouts: copy.layouts.map((layout) => ({
      ...layout,
      tabs: layout.tabs.map((tab) => ({ ...tab, main: tab.main.filter(stays), side: tab.side.filter(stays) })),
    })),
  };
  db.insert(databasePresentations).values({ databaseId: targetId, version: 1, document, changedBy: userId, changedAt: new Date() }).run();
  settleSectionViews(db, targetId, document);
}
