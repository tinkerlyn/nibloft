import { Queue } from "../storage/transaction";
import type { DeliveredNotification, ScheduledAlert } from "../../modules/notifications";
import { apnsAlertPayloadSchema, parsePushBody, type PushAlertKind } from "./contract";
import { readPending, readResolved, type Destination, type PendingEvent, type PushRequest } from "./protocol";

const prefix = "nibloft-push:";
const maxReminders = 63;
const historySeconds = 86400;
// A remote hint gets its own window. Foreground-only reconciliation uses server time.
const alertWindow = 240;
const clockTolerance = 15;
const handleWriteGrace = 30;
const deliveryQueue = new Queue();
const plans = new WeakMap<AlertCenter, Map<string, ScheduledAlert>>();
const presentations = new WeakMap<AlertCenter, Map<string, { occurredAt: number; expiresAt: number }>>();

export type LocalAlert = { title: string; body: string };
export type AlertCenter = {
  schedule(
    id: string,
    title: string,
    body: string,
    due: number | null,
    target: string | null,
    installationId?: string,
    handles?: string[],
  ): Promise<void | boolean>;
  associate?(installationId: string, handles: string[]): Promise<void>;
  scheduled(): Promise<string[]>;
  scheduledAlerts?(): Promise<ScheduledAlert[]>;
  delivered(): Promise<DeliveredNotification[]>;
  removeScheduled(ids: string[]): Promise<void>;
  removeDelivered(ids: string[]): Promise<void>;
};

export type LocalReminder = { reminderId: string; pageId: string; dueAt: number };
export type ReminderSource = {
  read(): Promise<readonly LocalReminder[]>;
  subscribe(listener: () => void): () => void;
};

export function eventKey(event: PendingEvent): string {
  const d = event.destination;
  const [name, id] = "commentId" in d ? ["comment", d.commentId] : [event.kind, "reminderId" in d ? d.reminderId : "noticeId" in d ? d.noticeId : d.mentionId];
  // Shown once more, even if its first alert is remembered as shown.
  return event.again ? `later:${id}:${event.occurredAt}` : `${name}:${id}`;
}

/** Only these are also alerts of the iPad's own, from the copy it keeps. */
const isLocalReminder = (event: PendingEvent) => "reminderId" in event.destination && !event.again;

export const alertId = (partition: string, key: string) => prefix + partition + ":" + key;
export const presentationTarget = (partition: string, pageId: string) => partition + ":" + pageId;

export async function removeAccountAlerts(center: AlertCenter, partition: string, installationId?: string, kinds?: readonly PushAlertKind[]) {
  const scope = alertId(partition, "");
  const matches = (id: string) =>
    id.startsWith(scope) && (!kinds || kinds.some((kind) => id.startsWith(scope + kind + ":") || (kind === "reminder_due" && id.startsWith(scope + "later:"))));
  const [pending, delivered] = await Promise.all([center.scheduled(), center.delivered()]);
  await Promise.all([
    center.removeScheduled(pending.filter(matches)),
    center.removeDelivered(delivered.filter((item) => matches(item.id) || (!!installationId && item.installationId === installationId)).map(({ id }) => id)),
  ]);
}

type ReminderAccount = {
  partition: string;
  installationId?: string;
  reminders: readonly LocalReminder[];
  presented?: ReadonlyMap<string, number>;
  copy: LocalAlert;
  live(): boolean;
};

function settledPlan(a: ScheduledAlert, b?: ScheduledAlert) {
  return b && a.dueAt === b.dueAt && a.target === b.target && a.installationId === b.installationId && a.title === b.title && a.body === b.body;
}

export async function scheduleReminders(center: AlertCenter, accounts: readonly ReminderAccount[], now: number, exclusive = false) {
  return deliveryQueue.add(async () => {
    const previous = plans.get(center);
    const scheduledRead = center.scheduledAlerts?.() ?? center.scheduled().then((ids) => ids.map((id) => previous?.get(id) ?? { id }));
    const [scheduled, delivered] = await Promise.all([scheduledRead, center.delivered()]);
    const settled = new Map(scheduled.map((request) => [request.id, request]));
    plans.set(center, settled);
    const recent = presentations.get(center);
    if (recent) for (const [id, value] of recent) if (value.expiresAt <= now) recent.delete(id);
    const scopes = accounts.map(({ partition }) => alertId(partition, "reminder_due:"));
    const inScope = (id: string) =>
      exclusive ? id.startsWith(prefix) && id.slice(prefix.length).split(":")[1] === "reminder_due" : scopes.some((scope) => id.startsWith(scope));
    const ours = scheduled.map(({ id }) => id).filter(inScope);
    const capacity = Math.max(0, maxReminders - (scheduled.length - ours.length));
    const pending = new Set(ours);
    const occurrences = new Map(
      accounts.flatMap((account) =>
        account.live() ? account.reminders.map((reminder) => [alertId(account.partition, "reminder_due:" + reminder.reminderId), reminder.dueAt] as const) : [],
      ),
    );
    const withdrawn = delivered.filter(({ id, reminderDue }) => reminderDue !== undefined && inScope(id) && occurrences.get(id) !== reminderDue);
    const withdrawnIds = new Set(withdrawn.map(({ id }) => id));
    const existing = new Set(delivered.flatMap(({ id }) => (withdrawnIds.has(id) ? [] : [id])));
    const entries = accounts.flatMap((account) =>
      account.live()
        ? account.reminders.flatMap((reminder) => {
            const id = alertId(account.partition, "reminder_due:" + reminder.reminderId);
            const presentedThrough = Math.max(account.presented?.get(reminder.reminderId) ?? -Infinity, recent?.get(id)?.occurredAt ?? -Infinity);
            // A just-due request already handed to iPadOS must be allowed to fire.
            const due = reminder.dueAt;
            return Number.isSafeInteger(due) && due > presentedThrough && (due > now || (pending.has(id) && due > now - clockTolerance)) && !existing.has(id)
              ? [{ account, reminder, id }]
              : [];
          })
        : [],
    );
    entries.sort((a, b) => a.reminder.dueAt - b.reminder.dueAt || (a.id < b.id ? -1 : 1));
    const selected = [...new Map(entries.map((entry) => [entry.id, entry])).values()].slice(0, capacity);
    const desired = new Set(selected.map(({ id }) => id));
    const obsolete = ours.filter((id) => !desired.has(id));
    if (obsolete.length) await center.removeScheduled(obsolete);
    if (withdrawn.length) await center.removeDelivered([...withdrawnIds]);
    for (const { account, reminder, id } of selected) {
      if (!account.live() || reminder.dueAt <= now) continue;
      const request = {
        id,
        dueAt: reminder.dueAt,
        target: presentationTarget(account.partition, reminder.pageId),
        installationId: account.installationId,
        ...account.copy,
      };
      if (settledPlan(request, settled.get(id))) continue;
      const added = await center.schedule(id, request.title, request.body, request.dueAt, request.target, request.installationId);
      if (!account.live()) await center.removeScheduled([id]);
      else if (added !== false) settled.set(id, request);
    }
  });
}

export type DeliveryAccount = {
  partition: string;
  installationId: string;
  categories: readonly PushAlertKind[];
  server: PushRequest;
  live(): boolean;
  copy(event: PendingEvent): Promise<LocalAlert>;
  seen(key: string, now: number): Promise<boolean>;
  claim(key: string, expiresAt: number, now: number): Promise<boolean>;
  rememberReminder?(reminderId: string, occurredAt: number, expiresAt: number, now: number): Promise<void>;
};

type PendingSnapshot = { events: PendingEvent[]; serverTime?: number; fetchedAt: number };
export type RemoteReceipt = { receivedAt: number; presented: boolean };

export async function fetchPending(account: DeliveryAccount): Promise<PendingSnapshot | undefined> {
  if (!account.live()) return;
  const reply = await account.server("POST", "/pending", JSON.stringify({ installationId: account.installationId }));
  if (reply.status !== 200 || !account.live()) return;
  const events = readPending(reply.body);
  if (!events) return;
  const time = Math.floor(Date.parse(reply.headers.date ?? "") / 1000);
  return {
    events: events.filter(({ kind }) => account.categories.includes(kind)),
    serverTime: Number.isSafeInteger(time) ? time : undefined,
    fetchedAt: Math.floor(Date.now() / 1000),
  };
}

export async function listPending(account: DeliveryAccount) {
  return (await fetchPending(account))?.events ?? [];
}

type Reconciliation = {
  serverTime?: number;
  fetchedAt?: number;
  receipts?: ReadonlyMap<string, RemoteReceipt>;
  withdraw?: boolean;
};

function handlesFor(item: DeliveredNotification) {
  return item.eventHandles ?? (item.eventHandle ? [item.eventHandle] : []);
}

export function matchesPushHandle(item: DeliveredNotification, installationId: string, handles: ReadonlySet<string>) {
  return item.installationId === installationId && handlesFor(item).some((handle) => handles.has(handle));
}

async function rememberReminder(center: AlertCenter, account: DeliveryAccount, event: PendingEvent, now: number) {
  if (!("reminderId" in event.destination) || event.again) return;
  const { reminderId } = event.destination;
  const id = alertId(account.partition, eventKey(event));
  const expiresAt = now + historySeconds;
  const recent = presentations.get(center) ?? new Map();
  const occurredAt = Math.max(event.occurredAt, recent.get(id)?.occurredAt ?? -Infinity);
  recent.set(id, { occurredAt, expiresAt });
  presentations.set(center, recent);
  await account.rememberReminder?.(reminderId, event.occurredAt, expiresAt, now);
}

export function presentPending(
  center: AlertCenter,
  account: DeliveryAccount,
  events: readonly PendingEvent[],
  now: number,
  clock = () => now,
  options: Reconciliation = {},
) {
  return deliveryQueue.add(async () => {
    if (!account.live()) return false;
    const [scheduled, delivered] = await Promise.all([center.scheduled(), center.delivered()]);
    if (!account.live()) return false;
    const existing = new Set(scheduled);
    const groups = new Map<string, PendingEvent[]>();
    for (const event of events) {
      if (!account.categories.includes(event.kind)) continue;
      const key = eventKey(event);
      const group = groups.get(key);
      if (group) group.push(event);
      else groups.set(key, [event]);
    }
    const matches = delivered.filter(({ installationId }) => installationId === account.installationId);
    const pendingHandles = new Set(events.flatMap(({ eventHandle }) => (eventHandle ? [eventHandle] : [])));
    const awaitingHandle = [...(options.receipts ?? [])].some(
      ([handle, receipt]) => receipt.presented && !pendingHandles.has(handle) && now - receipt.receivedAt < handleWriteGrace,
    );
    if (options.withdraw) {
      const currentIds = new Set([...groups.keys()].map((key) => alertId(account.partition, key)));
      await center.removeDelivered(
        matches.flatMap((item) => {
          if (currentIds.has(item.id) || handlesFor(item).some((handle) => pendingHandles.has(handle))) return [];
          // APNs can arrive ahead of the server writing back its handle.
          if (item.remote && (!item.deliveredAt || now - item.deliveredAt < handleWriteGrace)) return [];
          return [item.id];
        }),
      );
    }
    const deliveredIds = new Set(delivered.map(({ id }) => id));
    let changed = false;
    for (const [key, entries] of groups) {
      if (!account.live()) break;
      const id = alertId(account.partition, key);
      const handleSet = new Set(entries.flatMap(({ eventHandle }) => (eventHandle ? [eventHandle] : [])));
      const handles = [...handleSet];
      const receipts = handles.flatMap((handle) => {
        const receipt = options.receipts?.get(handle);
        return receipt ? [receipt] : [];
      });
      const hasReceipt = receipts.some(({ presented }) => presented);
      const shown = matches.filter((item) => matchesPushHandle(item, account.installationId, handleSet));
      if (hasReceipt || shown.length || deliveredIds.has(id)) {
        const isReminder = isLocalReminder(entries[0]!);
        const shownHandles = new Set(shown.flatMap((item) => handlesFor(item)));
        const presented = entries.filter(({ eventHandle }) => eventHandle && (options.receipts?.get(eventHandle)?.presented || shownHandles.has(eventHandle)));
        if (isReminder && deliveredIds.has(id) && !presented.length) presented.push(entries[0]!);
        for (const event of presented) await rememberReminder(center, account, event, now);
        if ((hasReceipt || shown.length || (isReminder && deliveredIds.has(id))) && existing.has(id)) await center.removeScheduled([id]);
        if (!account.live()) break;
        await account.claim(key, now + historySeconds, now);
        // Keep the replica-backed reminder when iPadOS also displayed its opaque push.
        const deliveredForEvent = new Set(isReminder && deliveredIds.has(id) ? [id] : []);
        for (const item of shown) deliveredForEvent.add(item.id);
        if (account.live() && deliveredForEvent.size > 1) await center.removeDelivered([...deliveredForEvent].slice(1));
        if (account.live() && handles.length) await center.associate?.(account.installationId, handles);
        continue;
      }
      // The server can expose the event before it attaches the relay's handle.
      if (existing.has(id) || (!handles.length && awaitingHandle)) continue;
      const event = entries.find(({ kind }) => kind === "mention") ?? entries[0]!;
      const liveWindow = () => {
        const current = clock();
        if (receipts.length) return receipts.some(({ receivedAt }) => current >= receivedAt - clockTolerance && current < receivedAt + alertWindow);
        const serverNow = options.serverTime === undefined ? current : options.serverTime + Math.max(0, current - (options.fetchedAt ?? now));
        return event.occurredAt <= serverNow + clockTolerance && serverNow < event.occurredAt + alertWindow;
      };
      if (!liveWindow() || (await account.seen(key, now)) || !account.live()) continue;
      const content = await account.copy(event);
      if (!account.live() || !liveWindow()) continue;
      const posted = await center.schedule(
        id,
        content.title,
        content.body,
        null,
        presentationTarget(account.partition, event.destination.pageId),
        account.installationId,
        handles,
      );
      if (account.live()) {
        // The native center can decline the add when a system banner won the race.
        await account.claim(key, now + historySeconds, now);
        if (account.live()) await rememberReminder(center, account, event, now);
        if (account.live() && handles.length) await center.associate?.(account.installationId, handles);
      }
      if (!account.live() && posted !== false) {
        await center.removeScheduled([id]);
        await center.removeDelivered([id]);
      } else if (posted !== false) changed = true;
    }
    return changed;
  });
}

export type TapFailure = "wrongAccount" | "wrongServer" | "sessionEnded" | "missing" | "retry";
export type TapResult = { destination: Destination } | { failure: TapFailure };

export function readRemoteAlert(payload: string) {
  const result = parsePushBody(apnsAlertPayloadSchema, payload);
  return result.success ? result.data : undefined;
}

export async function resolveTap(account: DeliveryAccount, handle: string, pinnedServer: () => boolean): Promise<TapResult> {
  if (!pinnedServer()) return { failure: "wrongServer" };
  if (!account.live()) return { failure: "sessionEnded" };
  const response = await account.server("POST", "/resolve", JSON.stringify({ installationId: account.installationId, eventHandle: handle }));
  if (!account.live() || response.status === 401) return { failure: "sessionEnded" };
  if (!pinnedServer()) return { failure: "wrongServer" };
  if (response.status !== 200) return { failure: response.status === 404 || response.status === 403 ? "missing" : "retry" };
  const event = readResolved(response.body);
  return event?.eventHandle === handle && account.categories.includes(event.kind) ? { destination: event.destination } : { failure: "missing" };
}
