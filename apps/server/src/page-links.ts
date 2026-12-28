import { and, eq, ne, sql } from "drizzle-orm";
import * as Y from "yjs";
import { pageReferenceId, withPageTitles, type ProseMirrorNode } from "@nibloft/shared";
import { dropLinkTitles } from "./collab.js";
import type { IndexerLog } from "./background-indexer.js";
import type { Db, DbLike } from "./db/index.js";
import { pageLinkWork, pageMentions, pages, pageSnapshots, pageTasks, reminders } from "./db/schema.js";
import { preserveMentionExcerpts } from "./mentions.js";
import { writeWithButtonVersions } from "./mobile/parity/actions/block-versions.js";
import { findReminders, storedLineText } from "./reminders.js";
import { findTasks, storedTaskText, taskText } from "./tasks.js";

/**
 * Up to version 0.4 a link to a page was stored with the page's title, which everyone who may read the text could read,
 * also of a page they may not see. Links are written with the id only since. This takes the titles out of what was
 * stored before: the texts of pages (their editing documents too), their older versions, and what is kept of their
 * lines for mentions, reminders and to-dos.
 *
 * The migration lists the pages with a text or older versions in `page_link_work`. The server works through the list in
 * the background after it started, and does a page at once when it is opened, sent to a device or changed. Nothing about
 * the page itself changes: not when or by whom it was last edited, nor who wrote its versions.
 */

/** A document as it read before: links as the text that was stored with them. */
export function withStoredTitles(node: ProseMirrorNode): ProseMirrorNode {
  if (pageReferenceId(node) !== undefined) return { type: "text", text: String(node.attrs?.title ?? "") };
  return node.content ? { ...node, content: node.content.map(withStoredTitles) } : node;
}

const LINK_NODES = ["pageLink", "pageMention"];
/** Whether a stored text can hold links at all, seen without reading it: SQLite looks for the names of the nodes. */
const holdsLinks = (column: typeof pages.contentState | typeof pages.contentJson | typeof pageSnapshots.content | typeof pageMentions.excerptSource) =>
  sql<number>`(${sql.join(
    LINK_NODES.map((name) => sql`coalesce(instr(CAST(${column} AS BLOB), CAST(${name} AS BLOB)), 0) > 0`),
    sql` OR `,
  )})`;

/** Takes the titles out of the links stored with a page, if that is still to be done. Returns whether it was. */
export function cleanPageLinks(db: DbLike, pageId: string): boolean {
  const waiting = db.select({ id: pageLinkWork.pageId }).from(pageLinkWork).where(eq(pageLinkWork.pageId, pageId)).get();
  if (!waiting) return false;
  db.transaction((tx) => {
    // First, as each save of the page's content comes back here.
    tx.delete(pageLinkWork).where(eq(pageLinkWork.pageId, pageId)).run();
    const page = tx
      .select({ json: pages.contentJson, state: pages.contentState })
      .from(pages)
      .where(and(eq(pages.id, pageId), sql`(${holdsLinks(pages.contentState)} OR ${holdsLinks(pages.contentJson)})`))
      .get();
    if (page) {
      const content = page.json as ProseMirrorNode | null;
      // What was kept of its lines is found by how they read with the titles.
      preserveMentionExcerpts(tx, pageId);
      if (content) keepLines(tx, pageId, content);
      cleanContent(tx, pageId, content, page.state);
    }
    // One version at a time: all those of a long text together can take more memory than a small server has.
    for (const { id } of tx
      .select({ id: pageSnapshots.id })
      .from(pageSnapshots)
      .where(and(eq(pageSnapshots.pageId, pageId), holdsLinks(pageSnapshots.content)))
      .all()) {
      const { content } = tx.select({ content: pageSnapshots.content }).from(pageSnapshots).where(eq(pageSnapshots.id, id)).get()!;
      const cleaned = withPageTitles(content as ProseMirrorNode);
      if (cleaned !== content) tx.update(pageSnapshots).set({ content: cleaned }).where(eq(pageSnapshots.id, id)).run();
    }
    for (const { id, source } of tx
      .select({ id: pageMentions.id, source: pageMentions.excerptSource })
      .from(pageMentions)
      .where(and(eq(pageMentions.pageId, pageId), holdsLinks(pageMentions.excerptSource)))
      .all()) {
      const cleaned = withPageTitles(source!);
      if (cleaned !== source) tx.update(pageMentions).set({ excerptSource: cleaned }).where(eq(pageMentions.id, id)).run();
    }
    // Excerpts from before their source was kept: the source is read since.
    tx.update(pageMentions)
      .set({ excerpt: "" })
      .where(and(eq(pageMentions.pageId, pageId), ne(pageMentions.excerpt, ""), sql`${pageMentions.excerptSource} IS NOT NULL`))
      .run();
  });
  return true;
}

function cleanContent(tx: DbLike, pageId: string, content: ProseMirrorNode | null, state: Buffer | null) {
  const set: Partial<typeof pages.$inferInsert> = {};
  const json = content && withPageTitles(content);
  if (json && json !== content) set.contentJson = json;
  if (state) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, new Uint8Array(state));
      if (dropLinkTitles(doc)) set.contentState = Buffer.from(Y.encodeStateAsUpdate(doc));
    } finally {
      doc.destroy();
    }
  }
  if (!Object.keys(set).length) return;
  const write = (db: DbLike) => void db.update(pages).set(set).where(eq(pages.id, pageId)).run();
  // The versions of the buttons are written with the JSON only: without it, those there are stay as they are.
  if (set.contentJson) writeWithButtonVersions(tx, pageId, json!, write);
  else write(tx);
}

/** The lines kept for reminders and to-dos, written as they are now: a to-do still knows when it was checked. */
function keepLines(tx: DbLike, pageId: string, content: ProseMirrorNode) {
  // A date copied within the page keeps its id: the first one counts, so it is set last.
  const lines = new Map(
    findReminders(content)
      .reverse()
      .map(({ mentionId, block }) => [mentionId, storedLineText(block)]),
  );
  for (const { id, mentionId, text } of tx.select().from(reminders).where(eq(reminders.pageId, pageId)).all()) {
    const line = lines.get(mentionId) ?? "";
    if (line !== text) tx.update(reminders).set({ text: line }).where(eq(reminders.id, id)).run();
  }
  const rows = tx.select().from(pageTasks).where(eq(pageTasks.pageId, pageId)).all();
  if (!rows.length) return;
  const tasks = findTasks(content);
  const read = new Map(tasks.map(({ line }) => [taskText(line && withStoredTitles(line)), storedTaskText(line)]));
  for (const { position, text } of rows) {
    // A page changed since its to-dos were read: they are read again, and found by their block.
    const line = read.get(text) ?? "";
    if (line !== text)
      tx.update(pageTasks)
        .set({ text: line })
        .where(and(eq(pageTasks.pageId, pageId), eq(pageTasks.position, position)))
        .run();
  }
}

/** How long the server works on the list before it lets requests go first. A page is done in one go, a very large one takes longer. */
const PORTION_MS = 25;

/**
 * Works through the list after an upgrade, in portions, and ends when it is empty. A portion is saved as one, since the
 * disk takes longer to save a page than the server to clean it: a server stopped in the middle goes on at its next start
 * with what is still in the list. A page that can't be read is left for then, as it was.
 */
export function createLinkCleaner(db: Db, log?: IndexerLog & { info: (obj: unknown, msg?: string) => void }) {
  let timer: NodeJS.Immediate | null = null;
  let stopped = false;
  let after = "";
  let done = 0;
  let started = 0;
  const next = db.$client.prepare<[string], { id: string }>("SELECT page_id AS id FROM page_link_work WHERE page_id > ? ORDER BY page_id LIMIT 1");
  /** Whether there may be more to do. */
  const portion = db.$client.transaction(() => {
    const until = performance.now() + PORTION_MS;
    do {
      const page = next.get(after);
      if (!page) return false;
      after = page.id;
      try {
        if (cleanPageLinks(db, page.id)) done++;
      } catch (err) {
        // With a full or broken disk nothing of the portion is saved.
        if (!db.$client.inTransaction) throw err;
        log?.error({ err, pageId: page.id }, "Could not clean the links of a page");
      }
    } while (performance.now() < until);
    return true;
  });
  const run = () => {
    timer = null;
    if (stopped) return;
    try {
      if (portion()) timer = setImmediate(run);
      else if (done) log?.info({ pages: done, ms: Math.round(performance.now() - started) }, "Links to pages are stored without titles now");
    } catch (err) {
      log?.error({ err }, "Could not clean the links of pages; the next start goes on with them");
    }
  };
  return {
    start() {
      if (stopped || timer) return;
      started = performance.now();
      timer = setImmediate(run);
    },
    stop() {
      stopped = true;
      if (timer) clearImmediate(timer);
      timer = null;
    },
  };
}
