import { downloadView, planDownloads } from "../downloads/model";
import { readData } from "../downloads/store";
import type { InboxItem } from "../notices/model";
import { dismisses, readableItems, readInbox, readInboxContext } from "../notices/replica";
import type { Replica } from "../storage";
import type { SyncEngine } from "../sync/engine";
import { readOutbox } from "../sync/outbox";
import type { CommandContext, RevisionObservation } from "../sync/types";
import { localReminders } from "./model";

export async function readDownloadedReminders(replica: Replica, active: () => boolean, now: number) {
  if (!active()) return [];
  const reminders = await replica.readSnapshot(function* (tx) {
    const inbox = yield* readInbox(tx);
    if (!inbox.items.some(({ reminder }) => reminder)) return [];
    const data = yield* readData(tx, now);
    const downloads = downloadView(data, planDownloads(data), { catalogSpaces: data.catalogSpaces, settings: data.settings, budget: 0 }, []);
    return localReminders(inbox, (id) => downloads.pages.get(id)?.readiness.status === "ready");
  });
  return active() ? reminders : [];
}

/** Takes a reminder away that is still to come. One that is due is a notice, and marked done as such. */
export async function dismissReminder(
  engine: SyncEngine,
  item: Pick<InboxItem, "reminder">,
  active: () => boolean = () => true,
  observed?: CommandContext,
  supersedes?: string,
) {
  const { reminder } = item;
  const target = reminder?.target;
  const revision = target?.fields.dismissed?.revision;
  if (!active() || !reminder || !target || !revision || target.id !== reminder.id) return;
  const context = observed ?? (await engine.readInbox()).context;
  if (!context || !active()) return;
  const observation: RevisionObservation = { ...context, target };
  // Validate again in the journal write. A grant can disappear or the browser
  // can change the reminder between rendering its row and tapping Done.
  let queued = true;
  const id = await engine.enqueue(
    { type: "reminder.dismiss", payload: { id: reminder.id }, base: { dismissed: revision }, dependsOn: [] },
    { personal: { pageId: reminder.pageId, authorName: "", ...(reminder.source && { source: reminder.source }) } },
    observation,
    function* (tx, id) {
      const source = yield* readInboxContext(tx);
      const current = (yield* readableItems(tx, reminder.id)).find((item) => item.reminder)?.reminder;
      const observed = current?.target?.fields.dismissed;
      const alreadyApplied = observed?.value === true;
      if (!active() || !source || !current || current.pageId !== reminder.pageId || (!alreadyApplied && observed?.revision !== revision)) {
        throw new Error("The inbox item changed.");
      }
      const entries = yield* readOutbox(tx, false, reminder.pageId);
      if (alreadyApplied || entries.some((entry) => entry.id !== id && dismisses(entry, current, source.context))) {
        yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [id]);
        queued = false;
      }
    },
    undefined,
    supersedes,
  );
  return queued ? id : undefined;
}
