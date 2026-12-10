import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db, DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { captureRowCommand, type RowChange } from "../../automations.js";
import { hasLinkLine, linkChildPage, unlinkChildPage } from "../../collab.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import type { Actor } from "./revisions.js";
import { deliverAction, type ActionEffect } from "../parity/actions/effects.js";

type Effect =
  | ActionEffect
  | { type: "row_created" | "row_edited"; databaseId: string; rowId: string; subscriptions: ReturnType<typeof captureRowCommand> }
  | { type: "relocate_link"; pageId: string; previousParent: string | null; parentId: string | null; closePages: boolean };

export function enqueueEffect(db: DbLike, actor: Actor, commandId: string, effect: Effect) {
  const id = canonicalPayloadHash([actor.userId, actor.sessionId, actor.incarnation, commandId, effect.type]);
  db.run(sql`INSERT INTO mobile_command_effects (id, incarnation, effect) VALUES (${id}, ${actor.incarnation}, ${JSON.stringify(effect)})`);
}

export function enqueueRowEffect(db: DbLike, actor: Actor, commandId: string, change: RowChange) {
  const subscriptions = captureRowCommand(db, change);
  if (change.before === null || subscriptions.length) {
    enqueueEffect(db, actor, commandId, {
      type: change.before === null ? "row_created" : "row_edited",
      databaseId: change.databaseId,
      rowId: change.rowId,
      subscriptions,
    });
  }
}

const effectDispatch = new WeakMap<Db, () => Promise<void>>();

export function wakeCommandEffects(db: Db) {
  return effectDispatch.get(db)?.();
}

export function commandEffects(app: FastifyInstance) {
  const { db, automations, collab } = app;
  const claim = db.$client.prepare<[], { id: string; effect: string; current: number }>(`
    DELETE FROM mobile_command_effects WHERE seq = (SELECT min(seq) FROM mobile_command_effects)
    RETURNING id, effect, incarnation = (SELECT incarnation FROM sync_instance WHERE id = 1) AS current
  `);

  async function deliver(id: string, effect: Effect) {
    if (effect.type === "action") return deliverAction(app, id, effect);
    if (effect.type !== "relocate_link") {
      if (effect.type === "row_created") app.liveEvents.rowCreated(effect.rowId);
      await automations.runCommandEvent(id, effect.databaseId, effect.rowId, effect.subscriptions);
      return;
    }
    const currentPage = () => db.select({ id: pages.id, parentId: pages.parentId, title: pages.title }).from(pages).where(eq(pages.id, effect.pageId)).get();
    if (effect.closePages) collab.closePages([effect.pageId]);
    const page = currentPage();
    if (effect.previousParent && page?.parentId !== effect.previousParent) {
      await unlinkChildPage(collab, db, effect.previousParent, effect.pageId);
    }
    const live = currentPage();
    if (live && effect.parentId && live.parentId === effect.parentId && !hasLinkLine(collab, db, effect.parentId, live.id)) {
      await linkChildPage(collab, db, effect.parentId, live);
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

  effectDispatch.set(db, wake);
  const timer = setInterval(() => void wake(), 60_000).unref();
  app.addHook("onReady", () => {
    void wake();
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    effectDispatch.delete(db);
    await pending;
  });
  return { wake };
}
