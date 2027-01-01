import { randomUUID } from "node:crypto";
import { and, desc, eq, lt, notInArray } from "drizzle-orm";
import * as Y from "yjs";
import { t, type RecentPage } from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { pages, pageVisits, users } from "./db/schema.js";
import { accountSpace } from "./own-space.js";
import { contentSearchText, encodeContent, setProsemirrorJSON, type ProseMirrorNode } from "./collab.js";
import { getPageRole, pageReader } from "./permissions.js";
import { pageMeta, summaryFor } from "./pages.js";

/** Widgets of a new home page; users then arrange it like any page. */
const DEFAULT_HOME: ProseMirrorNode = {
  type: "doc",
  content: [
    { type: "recentPages" },
    { type: "tasksList", attrs: { limit: 5 } },
    { type: "upcomingEvents", attrs: { sources: [], days: 14 } },
    { type: "favoritesList" },
    { type: "paragraph" },
  ],
};

/** Id of the user's home page, created (or created again, if it was deleted) in their account space. */
export function ensureHomePage(db: Db, userId: string): string {
  const user = db.select({ homePageId: users.homePageId }).from(users).where(eq(users.id, userId)).get();
  if (user?.homePageId && getPageRole(db, userId, user.homePageId)) return user.homePageId;
  const doc = new Y.Doc();
  setProsemirrorJSON(doc, DEFAULT_HOME);
  const { state, json } = encodeContent(doc);
  const id = randomUUID();
  db.transaction((tx) => {
    const workspaceId = accountSpace(tx, userId);
    tx.insert(pages)
      .values({
        id,
        workspaceId,
        parentId: null,
        title: t("home.title"),
        icon: "🏠",
        position: -1,
        createdBy: userId,
        contentState: state,
        contentJson: json,
        contentText: contentSearchText(json),
      })
      .run();
    tx.update(users).set({ homePageId: id }).where(eq(users.id, userId)).run();
  });
  return id;
}

export function homePageOf(db: DbLike, userId: string): string | null {
  return db.select({ homePageId: users.homePageId }).from(users).where(eq(users.id, userId)).get()?.homePageId ?? null;
}

/** How many visits are kept per user. */
const KEPT_VISITS = 100;
/** How many of them are read at once. */
const VISITS_READ = 25;
/** Opening the page visited last again within this time records nothing: it is already the most recent one. */
const SAME_VISIT = 60_000;

export function recordVisit(db: Db, userId: string, pageId: string) {
  const now = new Date();
  const latest = db.select().from(pageVisits).where(eq(pageVisits.userId, userId)).orderBy(desc(pageVisits.visitedAt)).limit(1).get();
  if (latest?.pageId === pageId && now.getTime() - latest.visitedAt.getTime() < SAME_VISIT) return;
  db.insert(pageVisits)
    .values({ userId, pageId, visitedAt: now })
    .onConflictDoUpdate({ target: [pageVisits.userId, pageVisits.pageId], set: { visitedAt: now } })
    .run();
  // Now and then, forget the oldest ones.
  if (Math.random() < 0.05) {
    const keep = db
      .select({ pageId: pageVisits.pageId })
      .from(pageVisits)
      .where(eq(pageVisits.userId, userId))
      .orderBy(desc(pageVisits.visitedAt))
      .limit(KEPT_VISITS)
      .all();
    db.delete(pageVisits)
      .where(
        and(
          eq(pageVisits.userId, userId),
          notInArray(
            pageVisits.pageId,
            keep.map((k) => k.pageId),
          ),
          lt(pageVisits.visitedAt, now),
        ),
      )
      .run();
  }
}

/** Pages the user opened lately, most recent first: those still readable and out of the trash, home page aside. */
export function recentPages(db: Db, userId: string, limit: number): RecentPage[] {
  const home = homePageOf(db, userId);
  const summary = summaryFor(db, userId);
  const result: RecentPage[] = [];
  // A few at a time: the first ones are nearly always enough.
  for (let offset = 0; offset < KEPT_VISITS && result.length < limit; offset += VISITS_READ) {
    const visits = db
      .select({ ...pageMeta, visitedAt: pageVisits.visitedAt })
      .from(pageVisits)
      .innerJoin(pages, eq(pages.id, pageVisits.pageId))
      .where(eq(pageVisits.userId, userId))
      .orderBy(desc(pageVisits.visitedAt))
      .limit(VISITS_READ)
      .offset(offset)
      .all();
    const canRead = pageReader(
      db,
      userId,
      visits.map((v) => v.id),
    );
    for (const v of visits)
      if (v.id !== home && canRead(v.id)) result.push({ ...summary(v), cover: v.cover, coverPosition: v.coverPosition, visitedAt: v.visitedAt.toISOString() });
  }
  return result.slice(0, limit);
}
