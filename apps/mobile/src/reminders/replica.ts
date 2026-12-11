import { downloadView, planDownloads } from "../downloads/model";
import { readData } from "../downloads/store";
import type { ReadTransaction, Replica, Task } from "../storage";
import { readCatalogState } from "../sync/catalog";
import type { SyncEngine } from "../sync/engine";
import { readOutbox, recoveryLocked, type Entry } from "../sync/outbox";
import { readPersonalState } from "../sync/personal/store";
import type { CommandContext, RevisionObservation } from "../sync/types";
import { isInboxCommand, localReminders, type Inbox, type InboxFrame } from "./model";

const action = {
  reminder: { type: "reminder.dismiss", field: "dismissed" },
  notification: { type: "notification.read", field: "read" },
} as const;

export const emptyInbox: Inbox = { reminders: [], activity: [], limited: false };

function* readInboxContext(tx: ReadTransaction): Task<{ context: CommandContext; limited: boolean } | undefined> {
  const catalog = yield* readCatalogState(tx);
  const personal = yield* readPersonalState(tx);
  if (!catalog || catalog.reset || !personal || personal.session !== catalog.session || personal.cursor.generation !== catalog.watermark.incarnation) return;
  return {
    context: { session: catalog.session, generation: catalog.watermark.incarnation },
    limited: personal.limited.some(({ category }) => category === "reminders" || category === "notifications"),
  };
}

function* readableFrames(tx: ReadTransaction, item?: { id: string; kind: InboxFrame["kind"] }): Task<InboxFrame[]> {
  const rows = yield* tx.all<{ frame: string }>(
    `SELECT p.frame FROM personal_frames p JOIN sync_frames c ON c.key = 'page:' || p.page_id
     WHERE ${item ? "p.kind = ? AND p.id = ?" : "p.kind IN ('reminder', 'notification')"} ORDER BY p.kind, p.id`,
    item ? [item.kind, item.id] : [],
  );
  return rows.map(({ frame }) => JSON.parse(frame) as InboxFrame);
}

function projects(entry: Entry, item: InboxFrame, context: CommandContext) {
  const { command, state } = entry;
  const { type, field } = action[item.kind];
  return (
    command.type === type &&
    command.payload.id === item.id &&
    entry.effect.personal?.pageId === item.pageId &&
    entry.generation === context.generation &&
    entry.session === context.session &&
    (state === "queued" || (state === "sent" && entry.reason !== "clock_skew") || (state === "applied" && entry.receipt?.outcome === "applied")) &&
    (item.kind === "notification" || command.base[field] === item.target?.fields[field]?.revision)
  );
}

function* readInbox(tx: ReadTransaction): Task<Inbox> {
  if (yield* recoveryLocked(tx)) return emptyInbox;
  const source = yield* readInboxContext(tx);
  if (!source) return emptyInbox;
  const frames = yield* readableFrames(tx);
  const entries = new Map<string, Entry[]>();
  for (const entry of yield* readOutbox(tx)) {
    if (!isInboxCommand(entry.command)) continue;
    const { id } = entry.command.payload;
    const group = entries.get(id);
    if (group) group.push(entry);
    else entries.set(id, [entry]);
  }
  const result: Inbox = { reminders: [], activity: [], ...source };
  for (const item of frames) {
    const optimistic = entries.get(item.id)?.some((entry) => projects(entry, item, source.context)) ?? false;
    if (item.kind === "reminder") {
      if (!optimistic && item.target?.fields.dismissed?.value !== true) result.reminders.push(item);
    } else {
      result.activity.push(optimistic ? { ...item, value: { ...item.value, read: true } } : item);
    }
  }
  return result;
}

export async function readReminderInbox(replica: Replica, active: () => boolean): Promise<Inbox> {
  if (!active()) return emptyInbox;
  const inbox = await replica.readSnapshot(readInbox);
  return active() ? inbox : emptyInbox;
}

export async function readDownloadedReminders(replica: Replica, active: () => boolean, now: number) {
  if (!active()) return [];
  const reminders = await replica.readSnapshot(function* (tx) {
    const inbox = yield* readInbox(tx);
    if (!inbox.reminders.length) return [];
    const data = yield* readData(tx, now);
    const downloads = downloadView(data, planDownloads(data), { catalogSpaces: data.catalogSpaces, settings: data.settings, budget: 0 }, []);
    return localReminders(inbox, (id) => downloads.pages.get(id)?.readiness.status === "ready");
  });
  return active() ? reminders : [];
}

export async function queueInboxAction(
  engine: SyncEngine,
  item: InboxFrame,
  active: () => boolean = () => true,
  observed?: CommandContext,
  supersedes?: string,
) {
  const { type, field } = action[item.kind];
  const target = item.target;
  const revision = target?.fields[field]?.revision;
  if (!active() || !target || !revision || target.id !== item.id) return;
  const context = observed ?? (await engine.readReminderInbox()).context;
  if (!context || !active()) return;
  const observation: RevisionObservation = { ...context, target };
  // Validate again in the journal write. A grant can disappear or the browser
  // can change the reminder between rendering its row and tapping Done.
  let queued = true;
  const id = await engine.enqueue(
    { type, payload: { id: item.id }, base: { [field]: revision }, dependsOn: [] },
    { personal: { pageId: item.pageId, authorName: "" } },
    observation,
    function* (tx, id) {
      const source = yield* readInboxContext(tx);
      const [current] = yield* readableFrames(tx, item);
      const observed = current?.target?.fields[field];
      const alreadyApplied = observed?.value === true;
      if (!active() || !source || current?.pageId !== item.pageId || (!alreadyApplied && observed?.revision !== revision)) {
        throw new Error("The inbox item changed.");
      }
      const entries = yield* readOutbox(tx, false, item.pageId);
      if (alreadyApplied || entries.some((entry) => entry.id !== id && projects(entry, current, source.context))) {
        yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [id]);
        queued = false;
      }
    },
    undefined,
    supersedes,
  );
  return queued ? id : undefined;
}
