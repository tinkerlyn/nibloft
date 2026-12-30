import { currentTokenScope, scopeAllows, withoutTokenScope } from "./api-tokens.js";
import { isTypedPage } from "./page-types.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  atLeast,
  cellFromText,
  COMPUTED_TYPES,
  dateOrderFor,
  fillTemplate,
  t,
  type CaptureInput,
  type CaptureTarget,
  type CaptureTargetInfo,
  type DatabaseProperty,
} from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { pages, users } from "./db/schema.js";
import { linkChildPage, writeInitialContent, type Collab } from "./collab.js";
import { withPageLinks } from "./item-links.js";
import { parseMarkdown } from "./markdown-in.js";
import { getPageRole } from "./permissions.js";
import { getPageMeta, nextPosition, toSummary, type PageMeta } from "./pages.js";
import { listProperties } from "./databases.js";
import { findUser, type Call } from "./buttons.js";
import { HttpError } from "./http.js";
import { knownUserIds, type UserRow } from "./users.js";

const TITLE_MAX = 200;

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
  return page && (page.kind === "page" || page.kind === "database" || page.kind === "row") && !isTypedPage(page) ? page : null;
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
      throw new HttpError(400, "bad_value", t("capture.badValue", { column: prop.name, error: err instanceof Error ? err.message : String(err) }));
    }
  }
  return out;
}

export function planCapture(db: DbLike, user: UserRow, input: CaptureInput & { destinationId?: string }) {
  const target = db.select({ captureTarget: users.captureTarget }).from(users).where(eq(users.id, user.id)).get()?.captureTarget;
  const destinationId = input.destinationId ?? target?.pageId;
  if (!destinationId) throw new HttpError(409, "capture_destination_required", t("capture.required"));
  const page = captureTargetPage(db, user.id, destinationId);
  if (!page) {
    if (!input.destinationId && currentTokenScope()) {
      // Only explain the scope of the account's own saved choice. Explicit IDs keep the opaque error.
      const saved = withoutTokenScope(() => captureTargetPage(db, user.id, destinationId));
      if (saved && !scopeAllows(saved.workspaceId)) throw new HttpError(409, "capture_destination_outside_scope", t("capture.outsideScope"));
    }
    throw new HttpError(409, "capture_destination_unavailable", t("capture.unreachable"));
  }
  const { title, markdown } = splitNote(input);
  if (page.kind === "database") {
    const presets = target?.pageId === page.id ? target.values : {};
    const values = presetCells(db, user, listProperties(db, page.id), presets, input.now, false, knownUserIds(db, user));
    return { destination: "database", parentId: page.id, title, markdown, values } as const;
  }
  return { destination: "page", parentId: page.id, title, markdown } as const;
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
export async function capture(db: Db, collab: Collab, appUrl: string, user: UserRow, input: CaptureInput & { destinationId?: string }, call: Call) {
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
  const content = markdown ? withPageLinks(db, user.id, appUrl, parseMarkdown(markdown)) : null;
  const page = db.transaction((tx) => {
    const created = insertCapturePage(tx, user.id, randomUUID(), plan);
    if (content) writeInitialContent(tx, created.id, content);
    return created;
  });
  if (content) collab.storeHooks.onStored?.(page.id, content);
  await linkChildPage(collab, db, parentId, page.id);
  return toSummary(page);
}

export function readCaptureTarget(db: DbLike, userId: string): CaptureTargetInfo {
  const target = db.select({ captureTarget: users.captureTarget }).from(users).where(eq(users.id, userId)).get()?.captureTarget ?? null;
  const page = target && captureTargetPage(db, userId, target.pageId);
  return {
    target,
    page: page ? { id: page.id, title: page.title, icon: page.icon, kind: page.kind as "page" | "database" | "row" } : null,
  };
}

export function saveCaptureTarget(db: DbLike, user: UserRow, input: { pageId: string; values?: Record<string, string> } | null) {
  return db.transaction((tx) => {
    let target: CaptureTarget | null = null;
    if (input) {
      const page = captureTargetPage(tx, user.id, input.pageId);
      if (!page) throw new HttpError(400, "bad_target", t("capture.badTarget"));
      const previous = readCaptureTarget(tx, user.id).target;
      const presets = input.values ?? (previous?.pageId === input.pageId ? previous.values : {});
      const properties = page.kind === "database" ? listProperties(tx, page.id).filter(presettable) : [];
      const values = Object.fromEntries(Object.entries(presets).filter(([id, text]) => text.trim() && properties.some((p) => p.id === id)));
      if (input.values) presetCells(tx, user, properties, values, undefined, true, knownUserIds(tx, user));
      target = { pageId: page.id, values };
    }
    tx.update(users).set({ captureTarget: target }).where(eq(users.id, user.id)).run();
    return target;
  });
}
