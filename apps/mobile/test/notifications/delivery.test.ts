import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import { LOCALES, tIn } from "../../src/reuse/i18n";
import {
  alertId,
  eventKey,
  listPending,
  presentPending,
  readRemoteAlert,
  removeAccountAlerts,
  resolveTap,
  scheduleReminders,
  type AlertCenter,
  type DeliveryAccount,
} from "../../src/notifications/delivery";
import { readPending, readRegistration, type PendingEvent } from "../../src/notifications/protocol";
import { relayTransport } from "../../src/notifications/relay";
import { acceptsNotificationLink } from "../../src/notifications/navigation";
import type { ConnectionSnapshot, ServerProfile } from "../../src/connection/types";
import type { DeliveredNotification } from "../../modules/notifications";

const { messages, now } = fixtures;
const instant = (id: string) => alertId("partition", id);
const reminder: PendingEvent = {
  eventHandle: messages.alert.eventHandle,
  destination: { pageId: "page", reminderId: "reminder" },
  occurredAt: now,
  kind: "reminder_due",
};
const notification = { id: instant(eventKey(reminder)) };

function center() {
  const local = new Set<string>();
  const posted = new Map<string, DeliveredNotification>();
  const device = {
    schedule: vi.fn<AlertCenter["schedule"]>(async (id, _title, _body, due) => {
      if (due) local.add(id);
      else posted.set(id, { id });
    }),
    scheduled: async () => [...local],
    delivered: async () => [...posted.values()],
    removeScheduled: vi.fn<AlertCenter["removeScheduled"]>(async (ids) => {
      for (const id of ids) local.delete(id);
    }),
    removeDelivered: vi.fn<AlertCenter["removeDelivered"]>(async (ids) => {
      for (const id of ids) posted.delete(id);
    }),
  };
  return { device, local, posted };
}

const response = (status: number, body: unknown) => ({ status, body: JSON.stringify(body), headers: {} });
function account(events: PendingEvent[] = [reminder]) {
  const seen = new Set<string>();
  return {
    partition: "partition",
    installationId: messages.prepare.installationId,
    categories: ["reminder_due"] as const,
    server: vi.fn<DeliveryAccount["server"]>(async (_method, path) => (path === "/pending" ? response(200, { events }) : response(200, reminder))),
    live: vi.fn(() => true),
    copy: vi.fn(async () => ({ title: "Reminder", body: "A locally saved title" })),
    seen: async (key: string) => seen.has(key),
    claim: vi.fn(async (key: string) => {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  } satisfies DeliveryAccount;
}

it("dedupes a pending reminder before and after the relay assigns its handle, including after clearing the banner", async () => {
  const { device, posted } = center();
  const a = account([{ ...reminder, eventHandle: null }]);
  expect(await presentPending(device, a, await listPending(a), now)).toBe(true);
  posted.clear();
  expect(await presentPending(device, a, [reminder], now + 1)).toBe(false);
  expect(device.schedule).toHaveBeenCalledExactlyOnceWith(
    notification.id,
    "Reminder",
    "A locally saved title",
    null,
    "partition:page",
    messages.prepare.installationId,
    [],
  );
  expect(a.server).toHaveBeenCalledWith("POST", "/pending", JSON.stringify({ installationId: a.installationId }));
});

it.each(["scheduled", "delivered", "remote"] as const)("dedupes against a %s notification", async (source) => {
  const { device, local, posted } = center();
  if (source === "scheduled") local.add(notification.id);
  if (source === "delivered") posted.set(notification.id, notification);
  if (source === "remote") posted.set("remote", { id: "remote", installationId: messages.prepare.installationId, eventHandle: reminder.eventHandle! });
  expect(await presentPending(device, account(), [reminder], now)).toBe(false);
  expect(device.schedule).not.toHaveBeenCalled();
});

it("never treats a remote notification from another installation as delivered for this one", async () => {
  const { device, posted } = center();
  posted.set("remote", { id: "remote", installationId: messages.intent.instanceHandle, eventHandle: reminder.eventHandle! });
  expect(await presentPending(device, account(), [reminder], now)).toBe(true);
});

it.each([now - 16, now + 240])("drops a future or expired event at %i", async (time) => {
  const { device } = center();
  const a = account();
  expect(await presentPending(device, a, [reminder], time)).toBe(false);
  expect(a.claim).not.toHaveBeenCalled();
  expect(device.schedule).not.toHaveBeenCalled();
});

it("skips a switched-off category in a batch sent directly to presentation", async () => {
  const { device, posted } = center();
  const a = account();
  const mention: PendingEvent = {
    ...reminder,
    kind: "mention",
    destination: { pageId: "page", mentionId: "mention" },
  };
  expect(await presentPending(device, a, [mention, reminder], now)).toBe(true);
  expect([...posted.keys()]).toEqual([notification.id]);
  expect(a.copy).toHaveBeenCalledTimes(1);
  expect(a.claim).toHaveBeenCalledTimes(1);
});

it("rechecks consent and account access before using local copy or posting", async () => {
  const { device } = center();
  const a = account([{ ...reminder, kind: "mention", destination: { pageId: "page", mentionId: "mention" } }]);
  expect(await listPending(a)).toEqual([]);
  a.copy.mockImplementationOnce(async () => {
    a.live.mockReturnValue(false);
    return { title: "Private", body: "Private" };
  });
  expect(await presentPending(device, a, [reminder], now)).toBe(false);
  expect(device.schedule).not.toHaveBeenCalled();
  expect(await listPending(a)).toEqual([]);
  expect(a.server).toHaveBeenCalledTimes(1);
});

it("removes a notification if the account ends while the OS is posting it", async () => {
  const { device, posted } = center();
  const a = account();
  device.schedule.mockImplementationOnce(async (id) => {
    posted.set(id, { id });
    a.live.mockReturnValue(false);
  });
  expect(await presentPending(device, a, [reminder], now)).toBe(false);
  expect(posted.size).toBe(0);
});

it("schedules the soonest reminders across accounts within the available capacity and removes dismissed or inaccessible items", async () => {
  const { device, local } = center();
  for (let i = 0; i < 61; i++) local.add("other:" + i);
  local.add(instant("reminder_due:dismissed"));
  const copy = { title: "Reminder", body: "Open the app" };
  const reminders = [
    { reminderId: "later", pageId: "page", dueAt: now + 30 },
    { reminderId: "sooner", pageId: "page", dueAt: now + 10 },
  ];
  const entries = [
    { partition: "partition", reminders, copy, live: () => true },
    { partition: "second", reminders: [{ ...reminders[0]!, dueAt: now + 20 }], copy, live: () => true },
    { partition: "locked", reminders: [{ ...reminders[0]!, dueAt: now + 1 }], copy, live: () => false },
  ];
  await scheduleReminders(device, entries, now);
  expect(local.size).toBe(63);
  expect(device.schedule.mock.calls.map(([id]) => id)).toEqual([instant("reminder_due:sooner"), alertId("second", "reminder_due:later")]);
  expect(local.has(instant("reminder_due:dismissed"))).toBe(false);
});

it("cleans up only the departing account's pending and delivered alerts", async () => {
  const { device, posted, local } = center();
  const another = alertId("second", eventKey(reminder));
  local.add(notification.id);
  local.add(another);
  posted.set(notification.id, notification);
  posted.set(another, { id: another });
  posted.set("remote", { id: "remote", installationId: messages.prepare.installationId });
  posted.set("other-remote", { id: "other-remote", installationId: messages.intent.instanceHandle });
  await removeAccountAlerts(device, "partition", messages.prepare.installationId);
  expect([...local]).toEqual([another]);
  expect([...posted.keys()]).toEqual([another, "other-remote"]);
});

it.each([
  [401, "sessionEnded"],
  [403, "missing"],
  [404, "missing"],
  [503, "retry"],
] as const)("opens a safe tap state for %s", async (status, reason) => {
  const a = account();
  a.server.mockResolvedValueOnce(response(status, {}));
  expect(await resolveTap(a, messages.alert.eventHandle, () => true)).toEqual({ failure: reason });
});

it("blocks a wrong host or locked session before sending a handle", async () => {
  const a = account();
  expect(await resolveTap(a, messages.alert.eventHandle, () => false)).toEqual({ failure: "wrongServer" });
  a.live.mockReturnValue(false);
  expect(await resolveTap(a, messages.alert.eventHandle, () => true)).toEqual({ failure: "sessionEnded" });
  expect(a.server).not.toHaveBeenCalled();
});

it("validates the handle and destination in the resolve response", async () => {
  const a = account();
  expect(await resolveTap(a, messages.alert.eventHandle, () => true)).toEqual({ destination: reminder.destination });
  a.server.mockResolvedValueOnce(response(200, { ...reminder, eventHandle: null }));
  expect(await resolveTap(a, messages.alert.eventHandle, () => true)).toEqual({ failure: "missing" });
  a.server.mockResolvedValueOnce(response(200, { ...reminder, destination: { pageId: "https://external.example", reminderId: "r1" } }));
  expect(await resolveTap(a, messages.alert.eventHandle, () => true)).toEqual({ failure: "missing" });
});

it("requires the originating account in the native link router", () => {
  const identity = { issuer: "https://a.example.test", instanceId: messages.intent.instanceId, userId: "owner" };
  const firstProfile = { issuer: identity.issuer, instanceId: identity.instanceId } as ServerProfile;
  const snapshot: ConnectionSnapshot = {
    ready: true,
    accounts: [
      { identity, state: "online" },
      { identity: { ...identity, userId: "other" }, state: "online" },
    ],
    profiles: [{ profile: firstProfile, state: "online" }],
  };
  expect(acceptsNotificationLink(identity, reminder.destination, snapshot)).toBe(true);
  expect(
    acceptsNotificationLink(identity, reminder.destination, {
      ...snapshot,
      accounts: [{ identity, state: "needs_sign_in" }],
    }),
  ).toBe(false);
  expect(
    acceptsNotificationLink(identity, reminder.destination, {
      ...snapshot,
      accounts: [{ identity, state: "online", deletionIntent: "pending" }],
    }),
  ).toBe(false);
  expect(
    acceptsNotificationLink(identity, reminder.destination, {
      ...snapshot,
      accounts: [{ identity, state: "online", recoveryPending: "session_revoked" }],
    }),
  ).toBe(false);
  expect(acceptsNotificationLink({ ...identity, userId: "unknown" }, reminder.destination, snapshot)).toBe(false);
  expect(acceptsNotificationLink({ ...identity, issuer: "https://external.example" }, reminder.destination, snapshot)).toBe(false);
  expect(acceptsNotificationLink({ ...identity, instanceId: "8".repeat(32) }, reminder.destination, snapshot)).toBe(false);
});

it("rejects malformed, duplicate or untrusted fields before use", () => {
  expect(readRemoteAlert(JSON.stringify(messages.alert))).toEqual(messages.alert);
  expect(readRemoteAlert(JSON.stringify({ ...messages.alert, issuer: "https://external.example" }))).toBeUndefined();
  expect(readRemoteAlert(JSON.stringify({ ...messages.alert, aps: { ...messages.alert.aps, "thread-id": messages.intent.instanceHandle } }))).toBeUndefined();
  expect(readRegistration('{"status":"unregistered","categories":[],"available":false,"available":true}')).toBeUndefined();
  expect(readRegistration('{"status":"unregistered","categories":[],"available":true}')).toEqual({ status: "unregistered", available: true, categories: [] });
  expect(readRegistration('{"status":"unregistered","categories":[],"available":true,"relay":"https://external.example"}')).toBeUndefined();
  expect(readPending(JSON.stringify({ events: [{ ...reminder, destination: { ...reminder.destination, url: "https://external.example" } }] }))).toBeUndefined();
});

it("blocks relay requests that escape the pinned origin or attempt to follow a redirect", async () => {
  const native = vi.fn(async () => ({ status: 307, headers: { location: "https://external.example" }, body: "" }));
  const relay = relayTransport("https://relay.example.test", native);
  await expect(relay("POST", "//external.example", "{}")).rejects.toThrow();
  expect(native).not.toHaveBeenCalled();
  await expect(relay("POST", "/v1/enrollment/start", JSON.stringify(messages.start))).rejects.toMatchObject({ code: "redirect_blocked" });
  expect(native).toHaveBeenCalledTimes(1);
  expect(native.mock.calls[0]).toHaveLength(1);
});

it.each(LOCALES)("matches shared %s alert copy to the iPadOS fallback resources", (locale) => {
  const resource = readFileSync(new URL(`../../modules/notifications/ios/Resources/${locale}.lproj/Localizable.strings`, import.meta.url), "utf8");
  expect(resource).toContain(`"PUSH_REMINDER_DUE" = "${tIn(locale, "mobilePush.reminderAlert")}";`);
  expect(resource).toContain(`"PUSH_COMMENT_REPLY" = "${tIn(locale, "mobilePush.replyAlert")}";`);
  expect(resource).toContain(`"PUSH_MENTION" = "${tIn(locale, "mobilePush.mentionAlert")}";`);
  expect(resource).toContain(`"PUSH_ASSIGNED" = "${tIn(locale, "mobilePush.assignedAlert")}";`);
  expect(resource).toContain(`"PUSH_WATCHED" = "${tIn(locale, "mobilePush.watchedAlert")}";`);
});

it("rechecks authorization and clock after reading local alert copy", async () => {
  const { device } = center();
  const a = account();
  let time = now;
  a.copy.mockImplementationOnce(async () => {
    time += 240;
    return { title: "Reminder", body: "Open the app" };
  });
  expect(await presentPending(device, a, [reminder], now, () => time)).toBe(false);
  expect(device.schedule).not.toHaveBeenCalled();
  expect(a.claim).not.toHaveBeenCalled();
});

it("does not post after account locks while reading the OS inventory", async () => {
  const { device } = center();
  const a = account();
  device.delivered = async () => {
    a.live.mockReturnValue(false);
    return [];
  };
  expect(await presentPending(device, a, [reminder], now)).toBe(false);
  expect(device.schedule).not.toHaveBeenCalled();
  expect(a.claim).not.toHaveBeenCalled();
});

it("rechecks pin and session after resolve and rejects a withdrawn category", async () => {
  const a = account();
  const pinned = vi.fn(() => true);
  a.server.mockImplementationOnce(async () => {
    pinned.mockReturnValue(false);
    return response(200, reminder);
  });
  expect(await resolveTap(a, messages.alert.eventHandle, pinned)).toEqual({ failure: "wrongServer" });
  pinned.mockReturnValue(true);
  a.server.mockResolvedValueOnce(response(200, { ...reminder, kind: "mention", destination: { pageId: "page", mentionId: "m" } }));
  expect(await resolveTap(a, messages.alert.eventHandle, pinned)).toEqual({ failure: "missing" });
  a.server.mockImplementationOnce(async () => {
    a.live.mockReturnValue(false);
    return response(200, reminder);
  });
  expect(await resolveTap(a, messages.alert.eventHandle, pinned)).toEqual({ failure: "sessionEnded" });
});

it("avoids reading OS notifications after a profile is no longer live", async () => {
  const { device } = center();
  const a = account();
  a.live.mockReturnValue(false);
  const scheduled = vi.spyOn(device, "scheduled");
  expect(await presentPending(device, a, [reminder], now)).toBe(false);
  expect(scheduled).not.toHaveBeenCalled();
});

it("ignores past, fractional, and already delivered reminders", async () => {
  const { device, posted } = center();
  posted.set(instant("reminder_due:shown"), { id: instant("reminder_due:shown") });
  const reminders = [
    { reminderId: "past", pageId: "page", dueAt: now - 1 },
    { reminderId: "fractional", pageId: "page", dueAt: now + 0.5 },
    { reminderId: "shown", pageId: "page", dueAt: now + 20 },
  ];
  await scheduleReminders(device, [{ partition: "partition", reminders, copy: { title: "Reminder", body: "Open the app" }, live: () => true }], now);
  expect(device.schedule).not.toHaveBeenCalled();
});

it("rechecks a profile that loses access during reminder removal", async () => {
  const { device, local } = center();
  local.add(instant("reminder_due:obsolete"));
  const live = vi.fn(() => true);
  device.removeScheduled.mockImplementationOnce(async () => {
    live.mockReturnValue(false);
  });
  const reminders = [{ reminderId: "future", pageId: "page", dueAt: now + 10 }];
  await scheduleReminders(device, [{ partition: "partition", reminders, copy: { title: "Reminder", body: "Open the app" }, live }], now);
  expect(device.schedule).not.toHaveBeenCalled();
});

it("reads notices about items, and what came back from later, with the database the item is in", () => {
  const read = (event: object) => readPending(JSON.stringify({ events: [{ eventHandle: null, occurredAt: now, ...event }] }));
  const row = { pageId: "row", databaseId: "tasks" };
  const good = [
    { kind: "assigned", destination: { ...row, noticeId: "n" } },
    { kind: "watched", destination: { ...row, noticeId: "n", threadId: "t" } },
    { kind: "mention", destination: { ...row, threadId: "t", commentId: "c" } },
    { kind: "reminder_due", again: true, destination: { ...row, noticeId: "n" } },
    { kind: "reminder_due", again: true, destination: { pageId: "page", mentionId: "m" } },
  ];
  for (const event of good) expect(read(event)).toEqual([{ eventHandle: null, occurredAt: now, ...event }]);
  const bad = [
    { kind: "reminder_due", destination: { ...row, noticeId: "n" } },
    { kind: "assigned", again: true, destination: { ...row, noticeId: "n" } },
    { kind: "assigned", destination: row },
    { kind: "assigned", destination: { ...row, noticeId: "n", mentionId: "m" } },
    { kind: "assigned", destination: { ...row, databaseId: "../x", noticeId: "n" } },
    { kind: "assigned", destination: { ...row, noticeId: "n", title: "Secret" } },
  ];
  for (const event of bad) expect(read(event)).toBeUndefined();
});

it("alerts once more for what came back, though its first alert was shown, and not twice", async () => {
  const { device, posted } = center();
  const a = { ...account(), categories: ["reminder_due", "assigned"] as const };
  const notice: PendingEvent = { eventHandle: null, kind: "assigned", occurredAt: now, destination: { pageId: "row", databaseId: "tasks", noticeId: "n" } };
  expect(await presentPending(device, a, [notice], now)).toBe(true);
  posted.clear();
  expect(await presentPending(device, a, [notice], now + 1)).toBe(false);
  const back: PendingEvent = { ...notice, kind: "reminder_due", again: true, occurredAt: now + 60 };
  expect(await presentPending(device, a, [back], now + 60)).toBe(true);
  posted.clear();
  expect(await presentPending(device, a, [back], now + 61)).toBe(false);
  expect(await presentPending(device, a, [reminder], now)).toBe(true);
  posted.clear();
  expect(await presentPending(device, a, [{ ...reminder, eventHandle: null, again: true, occurredAt: now + 60 }], now + 60)).toBe(true);
  await removeAccountAlerts(device, "partition", undefined, ["reminder_due"]);
  expect([...posted.keys()]).toEqual([]);
});
