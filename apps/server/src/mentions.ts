import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { atLeast, documentPageReferenceIds, iconText, pageReferenceId, tIn, type CommentNotification, type Locale, type PageTitleLookup } from "@nibloft/shared";
import { pageMentions, pages, users } from "./db/schema.js";
import { findGroup, groupMemberIds } from "./groups.js";
import type { DbLike } from "./db/index.js";
import { pageTitlesOf, prosemirrorToText, readContent, readStoredContents, type ProseMirrorNode } from "./collab.js";
import { withStoredTitles } from "./page-links.js";
import { getPageRole, historyStarts, pageReader, pageRolesForReaders } from "./permissions.js";
import { itemMarks, linkLabel, readablePageLabels } from "./item-links.js";
import { withoutTokenScope } from "./api-tokens.js";
import { watchByItself } from "./watching.js";

const EXCERPT = 200;

interface Found {
  mentionId: string;
  /** Someone mentioned, or… */
  userId: string | null;
  /** …a group: everyone in it is told. */
  groupId: string | null;
  by: string | null;
  block: ProseMirrorNode;
}

const excerptOf = (block: ProseMirrorNode, pageTitle?: PageTitleLookup) =>
  prosemirrorToText(block, pageTitle).replace(/\s+/g, " ").trim().slice(0, EXCERPT);

/** Keep a bounded prefix. A link keeps the id of its page: whoever reads the excerpt sees the title if they may see the page. */
function excerptSource(block: ProseMirrorNode): ProseMirrorNode {
  if (!documentPageReferenceIds(block).size) return { type: "text", text: excerptOf(block) };
  let textLeft = EXCERPT * 2;
  let bytesLeft = 4_096;
  function compact(node: ProseMirrorNode): ProseMirrorNode | undefined {
    if (textLeft <= 0 || bytesLeft <= 0) return undefined;
    const id = pageReferenceId(node);
    if (id !== undefined) {
      const result = { type: node.type, attrs: { pageId: id } };
      bytesLeft -= Buffer.byteLength(JSON.stringify(result)) + 1;
      return bytesLeft >= 0 ? result : undefined;
    }
    if (!documentPageReferenceIds(node).size) {
      const text = prosemirrorToText(node).replace(/\s+/g, " ").slice(0, textLeft);
      const result = { type: "text", text };
      textLeft -= text.length;
      bytesLeft -= Buffer.byteLength(JSON.stringify(result)) + 1;
      return bytesLeft >= 0 ? result : undefined;
    }
    const result: ProseMirrorNode = { type: node.type, content: [] };
    if (node.type === "tabsPanel" && typeof node.attrs?.title === "string") result.attrs = { title: node.attrs.title.trim().slice(0, EXCERPT) };
    bytesLeft -= Buffer.byteLength(JSON.stringify(result)) + 1;
    if (bytesLeft < 0) return undefined;
    for (const child of node.content ?? []) {
      const kept = compact(child);
      if (!kept) break;
      result.content!.push(kept);
    }
    return result;
  }
  return compact(block) ?? { type: "text", text: "" };
}

/** People and groups mentioned in a page's content, each with the line they are in. */
export function findMentions(content: ProseMirrorNode | null | undefined): Found[] {
  const out: Found[] = [];
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const walk = (node: ProseMirrorNode, block: ProseMirrorNode) => {
    if (node.type === "userMention") {
      const a = node.attrs ?? {};
      const userId = str(a.userId);
      const groupId = userId ? null : str(a.groupId);
      if (str(a.id) && (userId || groupId))
        out.push({
          mentionId: a.id as string,
          userId,
          groupId,
          by: str(a.by),
          block,
        });
      return;
    }
    const inline = node.content?.some((c) => c.type === "text" || c.type === "userMention");
    for (const c of node.content ?? []) walk(c, inline ? node : c);
  };
  if (content) walk(content, content);
  return out;
}

/**
 * Tells people newly mentioned in a page (once per mention) that can read it, unless they mentioned themselves. A
 * group mentioned tells everyone in it who can read the page, once.
 * Templates tell nobody: the pages made from them do.
 */
export async function syncMentions(app: FastifyInstance, pageId: string, content: ProseMirrorNode | null | undefined) {
  const { db } = app;
  const page = db.select({ title: pages.title, icon: pages.icon, template: pages.template }).from(pages).where(eq(pages.id, pageId)).get();
  if (!page || page.template) return;
  const found = findMentions(content);
  if (!found.length) return;
  const known = new Set(
    db
      .select({ mentionId: pageMentions.mentionId })
      .from(pageMentions)
      .where(
        and(
          eq(pageMentions.pageId, pageId),
          inArray(
            pageMentions.mentionId,
            found.map((f) => f.mentionId),
          ),
        ),
      )
      .all()
      .map((r) => r.mentionId),
  );
  for (const f of found) {
    if (known.has(f.mentionId)) continue;
    known.add(f.mentionId);
    // Only someone who can write here can have written the mention.
    const actorId = f.by && atLeast(getPageRole(db, f.by, pageId), "editor") ? f.by : null;
    const group = f.groupId ? findGroup(db, f.groupId) : undefined;
    if (f.groupId && !group) continue;
    const targets = f.userId ? [f.userId] : groupMemberIds(db, f.groupId!);
    if (!targets.length) continue;
    const source = excerptSource(f.block);
    const links = documentPageReferenceIds(source);
    const ids = new Set([...links, pageId]);
    const titles = pageTitlesOf(db, ids);
    const recipients = [];
    for (let offset = 0; offset < targets.length; offset += 200) {
      recipients.push(...db.select({ id: users.id, locale: users.locale, disabled: users.disabled })
        .from(users).where(inArray(users.id, targets.slice(offset, offset + 200))).all());
    }
    const actor = actorId ? db.select({ name: users.name }).from(users).where(eq(users.id, actorId)).get()?.name : null;
    for (let offset = 0; offset < recipients.length; offset += 200) {
      const candidates = recipients.slice(offset, offset + 200).filter(({ disabled, id }) => !disabled && id !== actorId);
      const role = withoutTokenScope(() => pageRolesForReaders(db, candidates.map(({ id }) => id), ids));
      const batch = candidates.filter(({ id }) => atLeast(role(id, pageId), "viewer"));
      if (!batch.length) continue;
      const inserted = db.insert(pageMentions).values(batch.map(({ id }) =>
        ({ id: randomUUID(), pageId, mentionId: f.mentionId, userId: id, actorId, excerptSource: source }),
      )).onConflictDoNothing().returning({ id: pageMentions.id, userId: pageMentions.userId }).all();
      // Named themselves: a group is often everybody.
      if (!group) watchByItself(db, pageId, inserted.map(({ userId }) => userId), "mentioned");
      const locales = new Map(batch.map(({ id, locale }) => [id, locale as Locale]));
      await Promise.all(
        inserted.map(({ id, userId }) => {
          const locale = locales.get(userId)!;
          const items = links.size ? withoutTokenScope(() => itemMarks(db, userId, links)) : {};
          const vars = { name: actor ?? tIn(locale, "mentions.someone"), page: `${iconText(page.icon)}${page.title || tIn(locale, "common.untitled")}` };
          return app.notifier.push(
            userId,
            {
              title: group ? tIn(locale, "mentions.pushGroup", { ...vars, group: group.name }) : tIn(locale, "mentions.push", vars),
              body: excerptOf(source, (target) =>
                atLeast(role(userId, target), "viewer") ? linkLabel(titles.get(target) ?? "", items[target]?.key) : undefined,
              ),
              url: `/page/${pageId}`,
              tag: id,
            },
            "mentions",
          );
        }),
      );
    }
  }
}

const emptyLegacyExcerpt: ProseMirrorNode = { type: "text", text: "" };

function verifiedLegacyExcerpt(row: { mentionId: string; excerpt: string }, found: Found[]) {
  const mention = found.find((item) => item.mentionId === row.mentionId && excerptOf(withStoredTitles(item.block)) === row.excerpt);
  return mention ? excerptSource(mention.block) : emptyLegacyExcerpt;
}

/** Preserve a legacy snapshot before the saved paragraph changes, while its source is still available. */
export function preserveMentionExcerpts(db: DbLike, pageId: string) {
  const legacy = db.select({ id: pageMentions.id, mentionId: pageMentions.mentionId, excerpt: pageMentions.excerpt })
    .from(pageMentions).where(and(eq(pageMentions.pageId, pageId), isNull(pageMentions.excerptSource), ne(pageMentions.excerpt, ""))).all();
  if (!legacy.length) return;
  const found = findMentions(readContent(null, db, pageId));
  for (const row of legacy) {
    db.update(pageMentions).set({ excerptSource: verifiedLegacyExcerpt(row, found), excerpt: "" }).where(eq(pageMentions.id, row.id)).run();
  }
}

/** The user's latest mentions in pages they can still read, as notifications, or those with these ids. */
export function listPageMentions(db: DbLike, userId: string, locale: Locale, references?: Set<string>, only?: string[]): CommentNotification[] {
  const rows = db
    .select({ m: pageMentions, title: pages.title, icon: pages.icon, actor: users.name })
    .from(pageMentions)
    .innerJoin(pages, eq(pages.id, pageMentions.pageId))
    .leftJoin(users, eq(users.id, pageMentions.actorId))
    .where(and(eq(pageMentions.userId, userId), isNull(pages.deletedAt), only && inArray(pageMentions.id, only)))
    .orderBy(desc(pageMentions.createdAt))
    .limit(only ? -1 : 50)
    .all();
  const canReadSource = pageReader(db, userId, rows.map(({ m }) => m.pageId));
  const start = historyStarts(db, userId);
  const readable = rows.filter(({ m }) => canReadSource(m.pageId) && m.createdAt.getTime() >= (start(m.pageId) ?? Infinity));
  const bodies = readStoredContents(db, readable.filter(({ m }) => !m.excerptSource && m.excerpt).map(({ m }) => m.pageId));
  const legacy = new Map([...bodies].map(([id, body]) => [id, findMentions(body)]));
  const ids = new Set<string>();
  const sources = readable.map(({ m }) => {
    let source = m.excerptSource;
    if (!source && m.excerpt) {
      source = verifiedLegacyExcerpt(m, legacy.get(m.pageId) ?? []);
      // Remember the verification result, including failure, so later reads skip the body.
      db.update(pageMentions).set({ excerptSource: source, excerpt: "" }).where(and(eq(pageMentions.id, m.id), isNull(pageMentions.excerptSource))).run();
    }
    if (source) documentPageReferenceIds(source, ids);
    return source;
  });
  if (references) for (const id of ids) references.add(id);
  const labels = readablePageLabels(db, userId, ids);
  return readable.map(({ m, title, icon, actor }, index) => {
    const source = sources[index];
    return {
      id: m.id,
      kind: "page_mention",
      pageId: m.pageId,
      pageTitle: title,
      pageIcon: icon,
      threadId: null,
      actorName: actor ?? tIn(locale, "mentions.someone"),
      excerpt: source ? excerptOf(source, (id) => labels.get(id)) : "",
      createdAt: m.createdAt.toISOString(),
      read: !!m.readAt,
    };
  });
}
