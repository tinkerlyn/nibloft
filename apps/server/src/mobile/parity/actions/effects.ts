import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { deliverButtonWebhook, type ButtonOperation } from "../../../buttons.js";
import { hasLinkLine, linkChildPage, type ProseMirrorNode } from "../../../collab.js";
import { automationRuns, pages } from "../../../db/schema.js";

export type ActionDelivery =
  | (Extract<ButtonOperation, { type: "webhook" }> & { runId: string | null })
  | { type: "row_created"; rowId: string }
  | { type: "page_created"; pageId: string }
  | { type: "link"; parentId: string; pageId: string }
  | { type: "content"; pageId: string; content: ProseMirrorNode }
  | { type: "finish_run"; runId: string };

export type ActionEffect = { type: "action"; deliveries: ActionDelivery[] };

export async function deliverAction(app: FastifyInstance, eventId: string, effect: ActionEffect) {
  const { db, collab } = app;
  const failures = new Map<string | null, string>();
  for (const [index, delivery] of effect.deliveries.entries()) {
    const id = `${eventId}:${index}`;
    try {
      switch (delivery.type) {
        case "webhook":
          if (!failures.has(delivery.runId)) await deliverButtonWebhook(db, delivery, false, id);
          break;
        case "row_created":
          app.liveEvents.rowCreated(delivery.rowId);
          break;
        case "page_created": {
          const page = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, delivery.pageId)).get();
          if (page) app.liveEvents.pageCreated(page.workspaceId);
          break;
        }
        case "link": {
          const page = db.select({ id: pages.id, parentId: pages.parentId, title: pages.title }).from(pages).where(eq(pages.id, delivery.pageId)).get();
          if (page?.parentId === delivery.parentId && !hasLinkLine(collab, db, delivery.parentId, page.id))
            await linkChildPage(collab, db, delivery.parentId, page);
          break;
        }
        case "content":
          collab.storeHooks.onStored?.(delivery.pageId, delivery.content);
          break;
        case "finish_run":
          db.update(automationRuns)
            .set({ error: failures.get(delivery.runId) ?? null })
            .where(eq(automationRuns.id, delivery.runId))
            .run();
          break;
      }
    } catch (error) {
      if (delivery.type === "webhook") failures.set(delivery.runId, error instanceof Error ? error.message : String(error));
      app.log.warn({ err: error, eventId: id }, "Mobile action delivery failed");
    }
  }
}
