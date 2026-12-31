import { t } from "@nibloft/shared";
import type { Db } from "./db/index.js";
import type { EventHandler } from "./event-handlers.js";
import { enqueueNotice, wantsPush } from "./mobile/push/store.js";
import { itemsOf } from "./notice-mail.js";
import { NOTICE_GIVEN, type GivenNotice } from "./notices.js";

/**
 * Notices as pushes to somebody's iPads. As with e-mail, what was joined into one notice is one push. This only puts it into
 * the outbox of the pushes. What is in there is an id: whether its person may still know of it, and whether it is still news,
 * is asked when it is sent (`eventDestination`).
 */
export const noticePushHandler = (db: Db): EventHandler<GivenNotice> => ({
  name: "notice-push",
  label: () => t("account.pushes"),
  reach: "inside",
  others:
    (tx) =>
    ({ kind, content }) => {
      if (kind !== NOTICE_GIVEN) return null;
      const given = content as GivenNotice;
      return wantsPush(tx, given.userId, given.about) ? { decision: given } : null;
    },
  async deliver({ decision, event, once }) {
    const { userId, about } = decision;
    // An import that gives somebody many items is one push, which leads to the first of them.
    const noticeId = "batch" in decision ? (await itemsOf(db, userId, decision.batch)).one : decision.noticeId;
    if (!noticeId) return;
    once("push", (tx) => {
      enqueueNotice(tx, { userId, noticeId, kinds: about, at: event.at });
      return true;
    });
  },
});
