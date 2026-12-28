import { atLeast, t, type PageRole } from "@nibloft/shared";
import { conditionsOf, sectionsOf } from "@nibloft/shared/narrow-database";
import { canControl, type PresentationDocument, type PresentationPreview, type PresentationState } from "@nibloft/shared/presentation";
import { and, eq, inArray } from "drizzle-orm";
import { conditionEffects, settleViews } from "./conditional-columns.js";
import { listProperties, liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databasePresentations, databaseViews, pages } from "./db/schema.js";
import { HttpError } from "./http.js";
import { narrowedToRow } from "./narrowing.js";
import { getPageRole, pageReader } from "./permissions.js";
import { assertChoosablePeople } from "./person-cells.js";
import { requireDatabase, requireRow } from "./row-creation.js";
import { storedPresentation } from "./stored-presentation.js";

/**
 * How the pages of a database's rows are arranged (docs/TRACKER_CONTRACTS.md, "The presentation document"). The browser's
 * route, the device's frame and command, and live events all come here, so that one function decides what of the document
 * somebody gets, and one checks what is saved.
 */

/**
 * What of a database's document a person gets: all of it, or with `row` what somebody gets who may read that row and has no
 * role on the database. Whether they may is the caller's to check. `stored`: another state than the present one.
 */
export function presentationFor(
  db: DbLike,
  userId: string,
  databaseId: string,
  row: { id: string; role: PageRole } | null,
  stored = storedPresentation(db, databaseId),
): PresentationState {
  if (!row) return stored;
  const { document } = stored;
  return { version: null, document: document && narrowedToRow(db, userId, databaseId, row.id, row.role, { document }).document };
}

export const readsWhole = (db: DbLike, userId: string, databaseId: string) => atLeast(getPageRole(db, userId, databaseId), "viewer");

/** For readers of the database, or of the row named. Everything else is answered like a database that doesn't exist. */
export function readPresentation(db: DbLike, userId: string, databaseId: string, rowId?: string): PresentationState {
  const part = rowId && !readsWhole(db, userId, databaseId) ? requireRow(db, userId, databaseId, rowId, "viewer") : null;
  if (!part) requireDatabase(db, userId, databaseId, "viewer");
  return presentationFor(db, userId, databaseId, part && { id: part.page.id, role: part.role });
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
  settleViews(db, userId, databaseId, stored.document, next.document);
  return { version: next.version, document: next.document };
}

/** What saving the document would do to the database's views. For those who may save it; changes nothing. */
export function previewPresentation(db: DbLike, userId: string, databaseId: string, document: PresentationDocument): PresentationPreview {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const stored = storedPresentation(db, databaseId).document;
  checkReferences(db, userId, databaseId, document, stored);
  return { columns: conditionEffects(db, userId, databaseId, stored, document) };
}

/** The databases whose views stand on the pages of this one's rows. */
export function databasesShownIn(db: DbLike, databaseId: string): string[] {
  return sectionsOf(storedPresentation(db, databaseId).document).flatMap((section) => (section.kind === "view" ? [section.databaseId] : []));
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
