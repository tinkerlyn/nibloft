import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { atLeast, documentPageReferenceIds, iconText, tIn, type CommentNotification, type Locale } from "@nibloft/shared";
import { groups, pageMentions, pages, users } from "./db/schema.js";
import { groupMemberIds } from "./groups.js";
import type { DbLike } from "./db/index.js";
import { prosemirrorToText, readContent, readStoredContents, type ProseMirrorNode } from "./collab.js";
import { getPageRole, pageReader, pageRolesForReaders } from "./permissions.js";
import { withoutTokenScope } from "./api-tokens.js";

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

const excerptOf = (block: ProseMirrorNode, canReadPage?: (id: string) => boolean) =>
  prosemirrorToText(block, canReadPage).replace(/\s+/g, " ").trim().slice(0, EXCERPT);

/** Keep a bounded prefix, with page IDs for the labels that may need filtering later. */
function excerptSource(block: ProseMirrorNode): ProseMirrorNode {
  if (!documentPageReferenceIds(block).size) return { type: "text", text: excerptOf(block) };
  let textLeft = EXCERPT * 2;
  let bytesLeft = 4_096;
  function compact(node: ProseMirrorNode): ProseMirrorNode | undefined {
    if (textLeft <= 0 || bytesLeft <= 0) return undefined;
    const id = node.attrs?.pageId;
    if ((node.type === "pageLink" || node.type === "pageMention") && typeof id === "string") {
      const result = { type: node.type, attrs: { pageId: id, title: String(node.attrs?.title ?? "").replace(/\s+/g, " ").slice(0, EXCERPT + 2) } };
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
    const group = f.groupId ? db.select({ name: groups.name }).from(groups).where(eq(groups.id, f.groupId)).get() : undefined;
    if (f.groupId && !group) continue;
    const targets = f.userId ? [f.userId] : groupMemberIds(db, f.groupId!);
    if (!targets.length) continue;
    const source = excerptSource(f.block);
    const ids = documentPageReferenceIds(source);
    ids.add(pageId);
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
      const locales = new Map(batch.map(({ id, locale }) => [id, locale as Locale]));
      await Promise.all(inserted.map(({ id, userId }) => {
        const locale = locales.get(userId)!;
        const vars = { name: actor ?? tIn(locale, "mentions.someone"), page: `${iconText(page.icon)}${page.title || tIn(locale, "common.untitled")}` };
        return app.notifier.push(userId, {
          title: group ? tIn(locale, "mentions.pushGroup", { ...vars, group: group.name }) : tIn(locale, "mentions.push", vars),
          body: excerptOf(source, (target) => atLeast(role(userId, target), "viewer")),
          url: `/page/${pageId}`,
          tag: id,
        }, "mentions");
      }));
    }
  }
}

const emptyLegacyExcerpt: ProseMirrorNode = { type: "text", text: "" };

function verifiedLegacyExcerpt(row: { mentionId: string; excerpt: string }, found: Found[]) {
  const mention = found.find((item) => item.mentionId === row.mentionId && excerptOf(item.block) === row.excerpt);
  return mention ? excerptSource(mention.block) : emptyLegacyExcerpt;
}

/** Preserve a legacy snapshot before the saved paragraph changes, while its source is still available. */
export function preserveMentionExcerpts(db: DbLike, pageId: string) {
  const legacy = db.select({ id: pageMentions.id, mentionId: pageMentions.mentionId, excerpt: pageMentions.excerpt })
    .from(pageMentions).where(and(eq(pageMentions.pageId, pageId), isNull(pageMentions.excerptSource), ne(pageMentions.excerpt, ""))).all();
  if (!legacy.length) return;
  const found = findMentions(readContent(null, db, pageId));
  for (const row of legacy) {
    db.update(pageMentions).set({ excerptSource: verifiedLegacyExcerpt(row, found) }).where(eq(pageMentions.id, row.id)).run();
  }
}

/** The user's latest mentions in pages they can still read, as notifications. */
export function listPageMentions(db: DbLike, userId: string, locale: Locale, references?: Set<string>): CommentNotification[] {
  const rows = db
    .select({ m: pageMentions, title: pages.title, icon: pages.icon, actor: users.name })
    .from(pageMentions)
    .innerJoin(pages, eq(pages.id, pageMentions.pageId))
    .leftJoin(users, eq(users.id, pageMentions.actorId))
    .where(and(eq(pageMentions.userId, userId), isNull(pages.deletedAt)))
    .orderBy(desc(pageMentions.createdAt))
    .limit(50)
    .all();
  const canReadSource = pageReader(db, userId, rows.map(({ m }) => m.pageId));
  const readable = rows.filter(({ m }) => canReadSource(m.pageId));
  const bodies = readStoredContents(db, readable.filter(({ m }) => !m.excerptSource && m.excerpt).map(({ m }) => m.pageId));
  const legacy = new Map([...bodies].map(([id, body]) => [id, findMentions(body)]));
  const ids = new Set<string>();
  const sources = readable.map(({ m }) => {
    let source = m.excerptSource;
    if (!source && m.excerpt) {
      source = verifiedLegacyExcerpt(m, legacy.get(m.pageId) ?? []);
      // Remember the verification result, including failure, so later reads skip the body.
      db.update(pageMentions).set({ excerptSource: source }).where(and(eq(pageMentions.id, m.id), isNull(pageMentions.excerptSource))).run();
    }
    if (source) documentPageReferenceIds(source, ids);
    return source;
  });
  if (references) for (const id of ids) references.add(id);
  const canReadPage = pageReader(db, userId, ids);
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
      excerpt: source ? excerptOf(source, canReadPage) : "",
      createdAt: m.createdAt.toISOString(),
      read: !!m.readAt,
    };
  });
}
