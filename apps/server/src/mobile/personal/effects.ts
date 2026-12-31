import type { FastifyInstance } from "fastify";
import { cleanDeletedAttachments } from "../../attachments.js";
import { readContent } from "../../collab.js";
import { deliverCommentPushes, type CommentPush } from "../../routes/comments.js";
import { personalEventRecipients } from "./recipients.js";

export type PersonalEffect =
  | { type: "personal_task"; pageId: string }
  | { type: "personal_comment"; deliveries: CommentPush[] }
  | { type: "personal_comment_files"; removed: string[] }
  | {
      type: "personal_timer";
      userId: string;
      data: { kind: "state"; rev: number } | { kind: "prefs" } | { kind: "log"; trackerId: string };
      stateRev?: number;
    };

export function deliverPersonalEffect(app: FastifyInstance, effect: PersonalEffect) {
  if (effect.type === "personal_task") {
    app.collab.storeHooks.onStored?.(effect.pageId, readContent(null, app.db, effect.pageId));
    return;
  }
  if (effect.type === "personal_timer") {
    if (!app.plugins.mobileTimer(effect.userId)) return;
    app.liveEvents.send(effect.userId, { type: "plugin", pluginId: "timer", data: effect.data });
    if (effect.stateRev !== undefined) {
      app.liveEvents.send(effect.userId, { type: "plugin", pluginId: "timer", data: { kind: "state", rev: effect.stateRev } });
    }
    return;
  }
  if (effect.type === "personal_comment_files") return cleanDeletedAttachments(app.db, app.config.dataDir, effect.removed);
  return deliverCommentPushes(
    app,
    effect.deliveries.filter(({ userId, pageId }) => personalEventRecipients(app.db, { kind: "reminder", userId, pageId }).size),
  );
}
