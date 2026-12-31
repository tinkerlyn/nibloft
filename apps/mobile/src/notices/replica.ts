import { NOTICES_READ, type MobileNoticeCommand } from "../reuse/notices";
import type { ReadTransaction, Task, WriteTransaction } from "../storage";
import { readCatalogState } from "../sync/catalog";
import { commandTime, enqueueIn, readOutbox, recoveryLocked, type Entry } from "../sync/outbox";
import { readPersonalState } from "../sync/personal/store";
import type { CommandContext, SyncServices } from "../sync/types";
import { isInboxCommand } from "../reminders/model";
import { isNoticeCommand, isWatchCommand, type WatchCommand } from "./commands";
import { afterCommand, emptyInbox, itemOf, knownKind, type Inbox, type InboxItem, type NoticeFrame, type ReminderFrame } from "./model";

export function* readInboxContext(tx: ReadTransaction): Task<(Pick<Inbox, "limited" | "complete"> & { context: CommandContext }) | undefined> {
  const catalog = yield* readCatalogState(tx);
  const personal = yield* readPersonalState(tx);
  if (!catalog || catalog.reset || !personal || personal.session !== catalog.session || personal.cursor.generation !== catalog.watermark.incarnation) return;
  return {
    context: { session: catalog.session, generation: catalog.watermark.incarnation },
    limited: personal.limited.some(({ category }) => category === "reminders" || category === "notifications"),
    complete: personal.notices === true,
  };
}

/**
 * Those about something that this account can still open: the page itself is in the catalog, or what it reaches the item by, its
 * database or a project. The server takes the others away with the next answer, but the catalog may know it first.
 */
export function* readableItems(tx: ReadTransaction, id?: string): Task<InboxItem[]> {
  const rows = yield* tx.all<{ frame: string }>(
    `SELECT p.frame FROM personal_frames p
     WHERE p.kind IN ('reminder', 'notice') ${id === undefined ? "" : "AND p.id = ?"}
       AND EXISTS (SELECT 1 FROM sync_frames c WHERE c.key IN (
         'page:' || p.page_id,
         'page:' || coalesce(json_extract(p.frame, '$.source'), json_extract(p.frame, '$.value.page.source'))))
     ORDER BY p.kind, p.id`,
    id === undefined ? [] : [id],
  );
  return rows.flatMap(({ frame: kept }) => {
    const frame = JSON.parse(kept) as ReminderFrame | NoticeFrame;
    return frame.kind === "notice" && !knownKind(frame) ? [] : [itemOf(frame)];
  });
}

/** Whether this command made here counts already: it waits, is on its way, or the server's list doesn't have it yet. */
const counts = ({ state, reason, receipt }: Entry) =>
  state === "queued" || (state === "sent" && reason !== "clock_skew") || (state === "applied" && receipt?.outcome === "applied");

/** A reminder that is taken away by its own command, which is meant for the one that was seen. */
export function dismisses(entry: Entry, { id, pageId, target }: ReminderFrame, context: CommandContext) {
  const { command } = entry;
  return (
    command.type === "reminder.dismiss" &&
    command.payload.id === id &&
    entry.effect.personal?.pageId === pageId &&
    entry.generation === context.generation &&
    entry.session === context.session &&
    counts(entry) &&
    command.base.dismissed === target?.fields.dismissed?.revision
  );
}

export function* readInbox(tx: ReadTransaction): Task<Inbox> {
  if (yield* recoveryLocked(tx)) return emptyInbox;
  const source = yield* readInboxContext(tx);
  if (!source) return emptyInbox;
  const { context } = source;
  const made = (yield* readOutbox(tx)).filter(({ command }) => isNoticeCommand(command) || isInboxCommand(command));
  const items = (yield* readableItems(tx)).flatMap((item) => {
    const { reminder } = item;
    if (reminder && (reminder.target?.fields.dismissed?.value === true || made.some((entry) => dismisses(entry, reminder, context)))) return [];
    let { notice } = item;
    for (const entry of made) {
      const { command } = entry;
      if (!isNoticeCommand(command) || isWatchCommand(command) || !command.payload.ids.includes(item.id) || !counts(entry)) continue;
      notice = afterCommand(notice, command, commandTime(entry.wire_command?.id ?? entry.id));
    }
    return notice === item.notice ? [item] : [{ ...item, notice }];
  });
  return { ...source, items };
}

type NoticeAction = Exclude<MobileNoticeCommand, WatchCommand> extends infer C ? (C extends MobileNoticeCommand ? { type: C["type"]; payload: Omit<C["payload"], "id"> } : never) : never;

/** Leaves what a person did with these notices for the server. `supersedes`: a refused one that they try again. */
export function* queueNoticesIn(tx: WriteTransaction, services: Pick<SyncServices, "randomBytes" | "now">, { type, payload }: NoticeAction, supersedes?: string): Task<void> {
  let { ids } = payload;
  if (type === "notices.read") {
    // Reading goes on while one scrolls. What nobody has sent yet goes with it.
    const waiting = yield* tx.all<{ id: string; ids: string }>(
      `SELECT id, json_extract(command, '$.payload.ids') AS ids FROM sync_outbox
       WHERE state = 'queued' AND wire_command IS NULL AND json_extract(command, '$.type') = 'notices.read'`,
    );
    for (const one of waiting) {
      const together = [...new Set([...(JSON.parse(one.ids) as string[]), ...ids])];
      if (together.length > NOTICES_READ) continue;
      ids = together;
      yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [one.id]);
    }
  }
  if (!ids.length) return;
  yield* enqueueIn(
    tx,
    services,
    { type, payload: { ...payload, id: "notices", ids }, base: {}, dependsOn: [] } as Parameters<typeof enqueueIn>[2],
    {},
    undefined,
    supersedes,
  );
}
export type { NoticeAction };
