import { isTypedPage } from "./page-types.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import {
  atLeast,
  cellFromText,
  COMPUTED_TYPES,
  dateOrderFor,
  fillTemplate,
  t,
  type CaptureInput,
  type DatabaseProperty,
  type InboxItem,
} from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { pages, users, workspaceMembers, workspaces } from "./db/schema.js";
import { linkChildPage, writeContent, type Collab } from "./collab.js";
import { parseMarkdown } from "./markdown-in.js";
import { getPageRole, requirePageRole } from "./permissions.js";
import { getPageMeta, nextPosition, toSummary, type PageMeta } from "./pages.js";
import { listProperties } from "./databases.js";
import { findUser, type Call } from "./buttons.js";
import { HttpError } from "./http.js";
import type { UserRow } from "./users.js";

const TITLE_MAX = 200;

/** Id of the user's inbox, created (or created again, if it was deleted) at the top of their personal workspace. */
export function ensureInbox(db: DbLike, userId: string): string {
  const user = db.select({ inboxPageId: users.inboxPageId }).from(users).where(eq(users.id, userId)).get();
  if (user?.inboxPageId && getPageRole(db, userId, user.inboxPageId)) return user.inboxPageId;
  const personal = db
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaces.kind, "personal")))
    .get();
  if (!personal) throw new Error("No personal workspace");
  const id = randomUUID();
  db.transaction((tx) => {
    tx.insert(pages)
      .values({ id, workspaceId: personal.id, parentId: null, title: t("inbox.title"), icon: "📥", position: -1, createdBy: userId })
      .run();
    tx.update(users).set({ inboxPageId: id }).where(eq(users.id, userId)).run();
  });
  return id;
}

/** The notes still in the inbox, the newest first. */
export function inboxItems(db: Db, inboxId: string): InboxItem[] {
  return db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, createdAt: pages.createdAt })
    .from(pages)
    .where(and(eq(pages.parentId, inboxId), isNull(pages.deletedAt)))
    .orderBy(desc(pages.createdAt))
    .all()
    .map((p) => ({ ...p, createdAt: p.createdAt.toISOString() }));
}

/** Splits a note: its title (given, or its first line) and the Markdown of the rest, with the link at the end. */
export function splitNote(input: CaptureInput): { title: string; markdown: string } {
  let title = input.title?.trim() ?? "";
  let body = input.text.replace(/\r\n?/g, "\n");
  if (!title) {
    const lines = body.split("\n");
    const first = lines.findIndex((l) => l.trim());
    if (first >= 0) {
      title = lines[first]!.replace(/^\s*(#{1,6}\s+|[-*]\s+(\[[ x]\]\s+)?)/, "").trim();
      body = lines.slice(first + 1).join("\n");
    }
  }
  const url = input.url?.trim();
  if (!title && url) title = url;
  if (title.length > TITLE_MAX) {
    body = `${title}\n\n${body}`;
    title = `${title.slice(0, TITLE_MAX - 1)}…`;
  }
  const markdown = [body.trim(), url && url !== title && !body.includes(url) ? `<${url}>` : ""].filter(Boolean).join("\n\n");
  return { title, markdown };
}

/** A page or database notes may be sent to: anything but a block, which the person may add to. */
export function captureTargetPage(db: DbLike, userId: string, pageId: string): PageMeta | null {
  if (!atLeast(getPageRole(db, userId, pageId), "editor")) return null;
  const page = getPageMeta(db, pageId);
  return page && page.kind !== "block" && !isTypedPage(page) ? page : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pad = (n: number) => String(n).padStart(2, "0");
const localNow = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Columns a destination may preset: not the title (the note's), nor computed ones or files. */
export const presettable = (p: DatabaseProperty) => p.type !== "title" && p.type !== "file" && !COMPUTED_TYPES.includes(p.type);

/**
 * The cells a database destination presets, from its texts ("today", "{{user}}", an option's name…), read like a
 * button's "Add a row" step. `strict` throws on a text that can't be read (when the destination is saved); otherwise
 * that cell is left out, so that a note is never lost to a column changed since.
 */
export function presetCells(
  db: DbLike,
  user: Pick<UserRow, "id" | "name" | "locale" | "dateOrder">,
  properties: DatabaseProperty[],
  values: Record<string, string>,
  now: string | undefined,
  strict: boolean,
  /** People a name or email may resolve to (null: anyone), so that a preset can't be used to look up accounts. */
  known: ReadonlySet<string> | null = null,
): Record<string, unknown> {
  const at = now ?? localNow(new Date());
  const vars = { today: at.slice(0, 10), now: at, user: user.name };
  const out: Record<string, unknown> = {};
  for (const [id, text] of Object.entries(values)) {
    const prop = properties.find((p) => p.id === id);
    if (!prop || !presettable(prop)) continue;
    try {
      const order = dateOrderFor(user.locale, user.dateOrder);
      let value = cellFromText(prop.type, fillTemplate(text, vars), { now: new Date(`${at}:00`), userId: user.id, order });
      if (value === undefined) continue;
      if (prop.type === "person") {
        value = (value as string[]).filter(Boolean).map((v) => (UUID.test(v) ? v : findUser(db, v)));
        if (known && (value as string[]).some((id) => !known.has(id))) throw new Error(t("button.unknownPerson", { name: text }));
      }
      out[id] = value;
    } catch (err) {
      if (!strict) continue;
      throw new HttpError(400, "bad_value", t("inbox.badValue", { column: prop.name, error: err instanceof Error ? err.message : String(err) }));
    }
  }
  return out;
}

export function planCapture(db: DbLike, user: UserRow, input: CaptureInput) {
  const target = db.select({ captureTarget: users.captureTarget }).from(users).where(eq(users.id, user.id)).get()?.captureTarget;
  const page = target ? captureTargetPage(db, user.id, target.pageId) : null;
  const { title, markdown } = splitNote(input);
  if (target && page?.kind === "database") {
    const values = presetCells(db, user, listProperties(db, page.id), target.values, input.now, false);
    return { destination: "database", parentId: page.id, title, markdown, values } as const;
  }
  if (page) return { destination: "page", parentId: page.id, title, markdown } as const;
  const parentId = ensureInbox(db, user.id);
  requirePageRole(db, user.id, parentId, "editor");
  return { destination: "inbox", parentId, title, markdown, fallback: target ? "destination_unavailable" : undefined } as const;
}

/** A rejected preset set gets one retry without presets. Permission and other errors are returned as-is. */
export function retryWithoutCapturePresets(error: unknown, values: Record<string, unknown>) {
  if (!(error instanceof HttpError) || error.statusCode !== 400 || !Object.keys(values).length) throw error;
}

export function insertCapturePage(db: DbLike, userId: string, id: string, { parentId, title }: { parentId: string; title: string }) {
  const parent = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, parentId)).get()!;
  return db
    .insert(pages)
    .values({
      id,
      workspaceId: parent.workspaceId,
      parentId,
      title,
      position: nextPosition(db, parent.workspaceId, parentId),
      createdBy: userId,
    })
    .returning()
    .get();
}

/** Browser captures use the row API so its authentication, templates and automation dispatch remain in effect. */
export async function capture(db: Db, collab: Collab, user: UserRow, input: CaptureInput, call: Call) {
  const plan = planCapture(db, user, input);
  const { parentId, title, markdown } = plan;
  if (plan.destination === "database") {
    const add = (values: Record<string, unknown>) =>
      call<{ row: { id: string } }>("POST", `/databases/${encodeURIComponent(parentId)}/rows`, { title, values, ...(markdown ? { markdown } : {}) });
    const { row } = await add(plan.values).catch((error: unknown) => {
      retryWithoutCapturePresets(error, plan.values);
      return add({});
    });
    return toSummary(db.select().from(pages).where(eq(pages.id, row.id)).get()!);
  }
  const page = insertCapturePage(db, user.id, randomUUID(), plan);
  if (markdown) await writeContent(collab, db, page.id, parseMarkdown(markdown));
  await linkChildPage(collab, db, parentId, page);
  return toSummary(page);
}
