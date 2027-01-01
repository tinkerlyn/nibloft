import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db, DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { cleanOrphanFiles } from "../../attachments.js";
import { captureRowCommand, type RowChange } from "../../automations.js";
import { hasLinkLine, linkChildPage, unlinkChildPage, type ProseMirrorNode } from "../../collab.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { listDescendants } from "../../pages.js";
import { isTypedPage } from "../../page-types.js";
import { linkDuplicate } from "../../sidebar-actions.js";
import { releaseCoverFile } from "../../covers.js";
import type { Actor } from "./revisions.js";
import { deliverPersonalEffect, type PersonalEffect } from "../personal/effects.js";
import { deliverAction, type ActionEffect } from "../parity/actions/effects.js";
import { findTitle } from "../../web-links.js";

type Effect =
  | ActionEffect
  | PersonalEffect
  | { type: "sidebar_close_pages"; pageId: string }
  | { type: "page_deleted"; pageIds: string[] }
  | { type: "cover_replaced"; pageId: string; previous: string }
  | { type: "row_copy_files" }
  /** What the browser's route does after it added a web link: the provider that knows it is asked, else the page for its title. */
  | { type: "web_link_added"; userId: string; linkId: string; url: string; provider: string | null }
  | { type: "sidebar_duplicate"; pageId: string; parentId: string | null; sourceId: string; filesCopied: boolean; hasTypedRows: boolean }
  | { type: "capture_content"; pageId: string }
  | {
      type: "row_created" | "row_edited";
      databaseId: string;
      rowId: string;
      commandId?: string;
      subscriptions: ReturnType<typeof captureRowCommand>;
      templateCopy?: true;
    }
  | { type: "relocate_link"; pageId: string; previousParent: string | null; parentId: string | null; closePages: boolean };

export function enqueueEffect(db: DbLike, actor: Actor, commandId: string, effect: Effect) {
  const id = canonicalPayloadHash([actor.userId, actor.sessionId, actor.incarnation, commandId, effect.type]);
  db.run(sql`INSERT INTO mobile_command_effects (id, incarnation, effect) VALUES (${id}, ${actor.incarnation}, ${JSON.stringify(effect)})`);
}

export function enqueueRowEffect(db: DbLike, actor: Actor, commandId: string, change: RowChange, templateCopy = false) {
  const subscriptions = captureRowCommand(db, change);
  if (change.before === null || subscriptions.length) {
    enqueueEffect(db, actor, commandId, {
      type: change.before === null ? "row_created" : "row_edited",
      databaseId: change.databaseId,
      rowId: change.rowId,
      commandId,
      subscriptions,
      ...(templateCopy ? { templateCopy: true } : {}),
    });
  }
}

const activeEffects = new WeakMap<Db, { wake: () => Promise<void> }>();

export function wakeCommandEffects(db: Db) {
  return activeEffects.get(db)?.wake();
}

export function commandEffects(app: FastifyInstance) {
  const { db, automations, collab } = app;
  const active = activeEffects.get(db);
  if (active) return active;
  const claim = db.$client.prepare<[], { id: string; effect: string; current: number }>(`
    DELETE FROM mobile_command_effects WHERE seq = (SELECT min(seq) FROM mobile_command_effects)
    RETURNING id, effect, incarnation = (SELECT incarnation FROM sync_instance WHERE id = 1) AS current
  `);

  async function deliver(id: string, effect: Effect) {
    if (effect.type === "personal_task" || effect.type === "personal_comment" || effect.type === "personal_comment_files" || effect.type === "personal_timer") return deliverPersonalEffect(app, effect);
    if (effect.type === "action") return deliverAction(app, id, effect);
    if (effect.type === "sidebar_close_pages") return collab.closePages([effect.pageId]);
    if (effect.type === "page_deleted") {
      collab.closePages(effect.pageIds);
      await cleanOrphanFiles(db, app.config.dataDir);
      return;
    }
    if (effect.type === "cover_replaced") return releaseCoverFile(db, app.config.dataDir, effect.pageId, effect.previous, null);
    if (effect.type === "row_copy_files") return app.extractor.wake();
    if (effect.type === "web_link_added") {
      const url = new URL(effect.url);
      if (effect.provider) app.linkProviders.added(effect.provider);
      // Nibloft's own pages say nothing without a session. Beyond the limit on pages read for a person, the address stays as the
      // title: the link was added while the device was offline, and refusing it now would take it away.
      else if (url.origin !== new URL(app.config.appUrl).origin && app.pageReadAllowed(effect.userId))
        // Not waited for: a slow site must not hold up the other effects or the device's answer.
        void findTitle(db, effect.linkId, url).catch((error: unknown) => app.log.debug({ err: error }, "title of a web link"));
      return;
    }
    if (effect.type === "capture_content") {
      const body = db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, effect.pageId)).get()?.json;
      if (body) collab.storeHooks.onStored?.(effect.pageId, body as ProseMirrorNode);
      return;
    }
    if (effect.type === "sidebar_duplicate") {
      if (effect.filesCopied) app.extractor.wake();
      if (effect.hasTypedRows) {
        for (const page of listDescendants(db, effect.pageId)) {
          if (page.kind === "row" && isTypedPage(page)) app.liveEvents.rowCreated(page.id);
        }
      }
      if (effect.parentId) await linkDuplicate(db, collab, effect.parentId, effect.sourceId, effect.pageId);
      return;
    }
    if (effect.type !== "relocate_link") {
      if (effect.type === "row_created") app.liveEvents.rowCreated(effect.rowId);
      if (effect.templateCopy) {
        for (const page of listDescendants(db, effect.rowId)) {
          if (page.kind === "row" && isTypedPage(page)) app.liveEvents.rowCreated(page.id);
        }
      }
      await automations.runCommandEvent(id, effect.commandId, effect.databaseId, effect.rowId, effect.subscriptions);
      return;
    }
    const currentPage = () => db.select({ id: pages.id, parentId: pages.parentId, title: pages.title }).from(pages).where(eq(pages.id, effect.pageId)).get();
    if (effect.closePages) collab.closePages([effect.pageId]);
    const page = currentPage();
    if (effect.previousParent && page?.parentId !== effect.previousParent) {
      await unlinkChildPage(collab, db, effect.previousParent, effect.pageId);
    }
    if (effect.parentId) await collab.loadingDocuments.get(effect.parentId);
    const live = currentPage();
    if (live && effect.parentId && live.parentId === effect.parentId && !hasLinkLine(collab, db, effect.parentId, live.id)) {
      await linkChildPage(collab, db, effect.parentId, live.id);
    }
  }

  let pending: Promise<void> | undefined;
  async function drain() {
    for (;;) {
      // The durable claim is committed before an external operation. Concurrent server
      // processes and later requests cannot dispatch this event again.
      const event = claim.get();
      if (!event) return;
      if (!event.current) continue;
      try {
        await deliver(event.id, JSON.parse(event.effect) as Effect);
      } catch (error) {
        app.log.warn({ err: error, eventId: event.id }, "Mobile command effect failed");
      }
    }
  }

  function wake() {
    pending ??= Promise.resolve()
      .then(drain)
      .catch((error) => {
        app.log.warn({ err: error }, "Could not dispatch mobile command effects");
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  const timer = setInterval(() => void wake(), 60_000).unref();
  app.addHook("onReady", () => {
    void wake();
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    activeEffects.delete(db);
    await pending;
  });
  const runner = { wake };
  activeEffects.set(db, runner);
  return runner;
}
