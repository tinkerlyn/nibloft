import { assertDocumentBody, assertPageTypeUnspecified, isTypedPage } from "./page-types.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { withPageTitles, type PageVersion } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { pages, pageSnapshots, users } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { notFound } from "./http.js";
import { assertUnlocked } from "./locks.js";
import { documentLinks } from "./item-links.js";
import { requirePageRole } from "./permissions.js";
import { currentTokenScope } from "./api-tokens.js";

/** Minimum time between two versions made while editing. */
export const SNAPSHOT_INTERVAL = 10 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Saves the page's current content as a version, unless nothing changed since the last one or, while people are
 * still editing (`force` false), the last one is too recent. Returns whether a version was made.
 */
export function recordSnapshot(
  db: DbLike,
  pageId: string,
  opts: { content: ProseMirrorNode; authors?: Iterable<string>; force?: boolean; restoredFrom?: Date; agent?: string; now?: Date },
): boolean {
  const now = opts.now ?? new Date();
  const content = withPageTitles(opts.content);
  const page = db.select({ title: pages.title, kind: pages.kind, pageType: pages.pageType }).from(pages).where(eq(pages.id, pageId)).get();
  if (!page || isTypedPage(page)) return false;
  const last = db
    .select({ id: pageSnapshots.id, createdAt: pageSnapshots.createdAt })
    .from(pageSnapshots)
    .where(eq(pageSnapshots.pageId, pageId))
    .orderBy(desc(pageSnapshots.createdAt))
    .limit(1)
    .get();
  // First the check that doesn't read the last version's content: most saves end here.
  if (last && !opts.force && now.getTime() - last.createdAt.getTime() < SNAPSHOT_INTERVAL) return false;
  const saved = last && !opts.restoredFrom ? getSnapshot(db, pageId, last.id) : undefined;
  if (saved?.title === page.title && JSON.stringify(saved.content) === JSON.stringify(content)) return false;
  db.insert(pageSnapshots)
    .values({
      id: randomUUID(),
      pageId,
      title: page.title,
      content,
      authors: [...new Set(opts.authors ?? [])],
      restoredFrom: opts.restoredFrom ?? null,
      agent: opts.agent ?? null,
      createdAt: now,
    })
    .run();
  pruneSnapshots(db, pageId, now);
  return true;
}

/**
 * Thins out old versions: all of the last day are kept, then the last one of each day for a month,
 * then the last one of each week.
 */
export function pruneSnapshots(db: DbLike, pageId: string, now = new Date()) {
  const rows = db
    .select({ id: pageSnapshots.id, createdAt: pageSnapshots.createdAt })
    .from(pageSnapshots)
    .where(eq(pageSnapshots.pageId, pageId))
    .orderBy(desc(pageSnapshots.createdAt))
    .all();
  const seen = new Set<string>();
  const drop: string[] = [];
  for (const r of rows) {
    const age = now.getTime() - r.createdAt.getTime();
    if (age < DAY) continue;
    const bucket = age < 30 * DAY ? `d${Math.floor(r.createdAt.getTime() / DAY)}` : `w${Math.floor(r.createdAt.getTime() / (7 * DAY))}`;
    if (seen.has(bucket)) drop.push(r.id);
    else seen.add(bucket);
  }
  if (drop.length)
    db.delete(pageSnapshots)
      .where(and(eq(pageSnapshots.pageId, pageId), inArray(pageSnapshots.id, drop)))
      .run();
}

export function listVersions(db: DbLike, pageId: string, page?: { offset: number; limit: number }): PageVersion[] {
  const query = db
    .select({
      id: pageSnapshots.id,
      createdAt: pageSnapshots.createdAt,
      title: pageSnapshots.title,
      authors: pageSnapshots.authors,
      restoredFrom: pageSnapshots.restoredFrom,
      agent: pageSnapshots.agent,
    })
    .from(pageSnapshots)
    .where(eq(pageSnapshots.pageId, pageId))
    .orderBy(...(page ? [desc(pageSnapshots.createdAt), desc(pageSnapshots.id)] : [desc(pageSnapshots.createdAt)]));
  const rows = page ? query.limit(page.limit).offset(page.offset).all() : query.all();
  const ids = [...new Set(rows.flatMap((r) => r.authors))];
  const names = new Map(
    ids.length
      ? db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, ids))
          .all()
          .map((u) => [u.id, u.name])
      : [],
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt.toISOString(),
    title: r.title,
    authors: r.authors.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! })),
    restoredFrom: r.restoredFrom?.toISOString() ?? null,
    agent: r.agent,
  }));
}

/** After an app or agent wrote a page's content with a token, keeps that content as a version marked with the token's name. */
export function recordAgentVersion(db: DbLike, pageId: string, content: ProseMirrorNode, userId: string) {
  const scope = currentTokenScope();
  if (scope) recordSnapshot(db, pageId, { content, authors: [userId], agent: scope.name, force: true });
}

export function getSnapshot(db: DbLike, pageId: string, id: string) {
  return db
    .select()
    .from(pageSnapshots)
    .where(and(eq(pageSnapshots.pageId, pageId), eq(pageSnapshots.id, id)))
    .get();
}

/** An older version as a person reads it: its links with what their pages show now, for those this person may see. */
export function shownSnapshot(db: DbLike, userId: string, snapshot: NonNullable<ReturnType<typeof getSnapshot>>) {
  const content = snapshot.content as ProseMirrorNode;
  const { title, items } = documentLinks(db, userId, [content]);
  return { content: withPageTitles(content, title), items };
}

export function requireHistoryPage(db: DbLike, userId: string, id: string, minimum: "viewer" | "editor") {
  const { page } = requirePageRole(db, userId, id, minimum);
  assertDocumentBody(page);
  return page;
}

export function prepareHistoryRestore(db: DbLike, userId: string, id: string, versionId: string, body: unknown) {
  const page = requireHistoryPage(db, userId, id, "editor");
  assertPageTypeUnspecified(body);
  if (page.kind === "database") throw notFound();
  assertUnlocked(page);
  const snapshot = getSnapshot(db, id, versionId);
  if (!snapshot) throw notFound();
  return { page, snapshot };
}

/** `content`: the page's body as the restore wrote it, which can hold more than the version (a link's missing attributes). */
export function finishHistoryRestore(db: DbLike, id: string, userId: string, snapshot: NonNullable<ReturnType<typeof getSnapshot>>, content: ProseMirrorNode) {
  db.update(pages).set({ title: snapshot.title, updatedAt: new Date(), updatedBy: userId }).where(eq(pages.id, id)).run();
  recordSnapshot(db, id, { content, authors: [userId], force: true, restoredFrom: snapshot.createdAt });
}
