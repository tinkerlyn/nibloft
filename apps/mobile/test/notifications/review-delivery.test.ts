// Review regressions for delivery ordering and response validation.
import { expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import { alertId, eventKey, fetchPending, presentPending, scheduleReminders, type AlertCenter, type DeliveryAccount } from "../../src/notifications/delivery";
import { readPending, readRegistration, readResolved, type PendingEvent } from "../../src/notifications/protocol";
import type { DeliveredNotification } from "../../modules/notifications";

const { messages, now } = fixtures;

function center() {
  const local = new Set<string>();
  const posted = new Map<string, DeliveredNotification & { body?: string }>();
  const device: AlertCenter = {
    schedule: vi.fn<AlertCenter["schedule"]>(async (id, _t, body, due, _target, installationId, eventHandles) => {
      if (due) local.add(id);
      else posted.set(id, { id, body, installationId, eventHandles });
    }),
    scheduled: async () => [...local],
    delivered: async () => [...posted.values()],
    removeScheduled: async (ids) => ids.forEach((id) => local.delete(id)),
    removeDelivered: async (ids) => ids.forEach((id) => posted.delete(id)),
  };
  return { device, local, posted };
}

function account(partition = "partition") {
  const seen = new Set<string>();
  return {
    partition,
    installationId: messages.prepare.installationId,
    categories: ["reminder_due", "mention", "comment_reply"] as const,
    server: vi.fn<DeliveryAccount["server"]>(),
    live: vi.fn(() => true),
    copy: vi.fn(async () => ({ title: "You were mentioned", body: "Open Nibloft to view the notification." })),
    seen: async (key: string) => seen.has(key),
    claim: vi.fn(async (key: string) => {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  } satisfies DeliveryAccount;
}

const mention = (occurredAt: number, id = "m1"): PendingEvent => ({
  eventHandle: messages.alert.eventHandle,
  kind: "mention",
  occurredAt,
  destination: { pageId: "page", mentionId: id },
});

it.each([300, 500])("reconciles an alert arriving %i seconds after the event without duplicating the foreground banner", async (age) => {
  const { device, posted } = center();
  const target = account();
  const event = mention(now - age);
  const receipts = new Map([[messages.alert.eventHandle, { receivedAt: now, presented: true }]]);
  posted.set("system-banner", { id: "system-banner", installationId: target.installationId, eventHandle: messages.alert.eventHandle, remote: true });
  expect(await presentPending(device, target, [event], now, () => now, { receipts })).toBe(false);
  expect([...posted.keys()]).toEqual(["system-banner"]);
  expect(target.claim).toHaveBeenCalledWith(eventKey(event), now + 86400, now);
  // A callback that did not show a system banner can still show the local alert.
  posted.clear();
  const another = account();
  receipts.set(messages.alert.eventHandle, { receivedAt: now, presented: false });
  expect(await presentPending(device, another, [event], now, () => now, { receipts })).toBe(true);
  expect(posted.size).toBe(1);
});

it.each(["copy", "schedule"] as const)("retries a %s failure before claiming, and serializes concurrent passes", async (step) => {
  const { device, posted } = center();
  const target = account();
  if (step === "copy") target.copy.mockRejectedValueOnce(new Error("replica busy"));
  else vi.mocked(device.schedule).mockRejectedValueOnce(new Error("center busy"));
  await expect(presentPending(device, target, [mention(now - 10)], now)).rejects.toThrow("busy");
  expect(target.claim).not.toHaveBeenCalled();
  const passes = await Promise.all([
    presentPending(device, target, [mention(now - 10)], now + 5),
    presentPending(device, target, [mention(now - 10)], now + 5),
  ]);
  expect(passes).toEqual([true, false]);
  expect(posted.size).toBe(1);
  expect(vi.mocked(device.schedule)).toHaveBeenCalledTimes(step === "copy" ? 1 : 2);
});

it.each([-60, 240])("uses server time when the device is skewed by %i seconds", async (offset) => {
  const local = center();
  expect(
    await presentPending(local.device, account(), [mention(now)], now + offset, () => now + offset, {
      serverTime: now,
      fetchedAt: now + offset,
    }),
  ).toBe(true);
});

it("posts a single alert for a comment that is both a reply and a mention and withdraws it when read", async () => {
  const { device, posted } = center();
  const target = account();
  const destination = { pageId: "page", threadId: "thread", commentId: "comment" };
  const reply: PendingEvent = { ...mention(now), kind: "comment_reply", destination };
  const mentionEvent: PendingEvent = { ...mention(now), eventHandle: null, destination };
  expect(eventKey(reply)).toBe(eventKey(mentionEvent));
  expect(await presentPending(device, target, [reply, mentionEvent], now)).toBe(true);
  expect(posted.size).toBe(1);
  expect(await presentPending(device, target, [], now + 1, () => now + 1, { withdraw: true })).toBe(false);
  expect(posted.size).toBe(0);
});

it("a local reminder and a server reminder_due event share one OS identifier", async () => {
  const { device, local, posted } = center();
  const target = account();
  await scheduleReminders(
    device,
    [
      {
        partition: "partition",
        reminders: [{ reminderId: "r1", pageId: "page", dueAt: now + 60 }],
        copy: { title: "A reminder is due", body: "x" },
        live: () => true,
      },
    ],
    now,
  );
  expect([...local]).toEqual([alertId("partition", "reminder_due:r1")]);
  const event: PendingEvent = { eventHandle: null, kind: "reminder_due", occurredAt: now, destination: { pageId: "page", reminderId: "r1" } };
  expect(alertId("partition", eventKey(event))).toBe([...local][0]);
  expect(await presentPending(device, target, [event], now)).toBe(false);
  expect(posted.size).toBe(0);
});

it("reminder capacity is shared with other pending requests; 63 cap across accounts", async () => {
  const { device, local } = center();
  for (let i = 0; i < 10; i++) local.add("other-" + i);
  const many = (p: string) => Array.from({ length: 50 }, (_, i) => ({ reminderId: p + i, pageId: "page", dueAt: now + 100 + i }));
  await scheduleReminders(
    device,
    ["a", "b"].map((partition) => ({ partition, reminders: many(partition), copy: { title: "t", body: "b" }, live: () => true })),
    now,
  );
  expect(local.size).toBe(63);
});

it("rejects duplicated members in pending, resolve, and registration bodies", () => {
  const dupResolve = `{"eventHandle":"${messages.alert.eventHandle}","kind":"mention","occurredAt":${now},"destination":{"pageId":"first","mentionId":"m","pageId":"second"}}`;
  const resolved = readResolved(dupResolve);
  const dupPending = `{"events":[],"events":[{"eventHandle":null,"kind":"mention","occurredAt":${now},"destination":{"pageId":"p","mentionId":"m"}}]}`;
  const pending = readPending(dupPending);
  const dupRegistration = `{"status":"unregistered","available":true,"categories":[],"available":false}`;
  expect(resolved).toBeUndefined();
  expect(pending).toBeUndefined();
  expect(readRegistration(dupRegistration)).toBeUndefined();
});

it.each(["active", "stale", "lapsed"])("rejects foreign receipts for a %s registration", (status) => {
  const other = { ...messages.capability, installationId: messages.intent.instanceHandle };
  const body = JSON.stringify({ status, available: true, categories: [], installationId: messages.prepare.installationId, receipt: other, renewAt: null });
  expect(readRegistration(body)).toBeUndefined();
});

it("requires a receipt for active registration and rejects a malformed receipt on a stale registration", () => {
  const registration = { available: true, categories: [], installationId: messages.prepare.installationId };
  const active = { ...registration, status: "active" };
  const stale = { ...registration, status: "stale" };
  expect(readRegistration(JSON.stringify({ ...active, receipt: messages.capability }))).toMatchObject({ receipt: messages.capability });
  expect(readRegistration(JSON.stringify(stale))).toMatchObject(stale);
  expect([
    readRegistration(JSON.stringify(active)),
    readRegistration(JSON.stringify({ ...stale, receipt: { ...messages.capability, expiresAt: "tomorrow" } })),
  ]).toEqual([undefined, undefined]);
});

it("accepts a large pending response and rejects anything above 128 events", () => {
  const events = Array.from({ length: 129 }, (_, i) => ({
    eventHandle: null,
    kind: "mention",
    occurredAt: now,
    destination: { pageId: "p", mentionId: "m" + i },
  }));
  expect(readPending(JSON.stringify({ events }))).toBeUndefined();
  expect(readPending(JSON.stringify({ events: events.slice(0, 128) }))).toHaveLength(128);
});

it.each([
  ["unknown field", { title: "hidden" }],
  ["handle alphabet", { eventHandle: "?" + "x".repeat(31) }],
  ["noninteger occurrence", { occurredAt: now + 0.5 }],
  ["nonpositive occurrence", { occurredAt: 0 }],
  ["unknown destination field", { destination: { pageId: "page", mentionId: "m", title: "hidden" } }],
  ["page ID route characters", { destination: { pageId: "page/../other", mentionId: "m" } }],
  ["mention and comment destination", { destination: { pageId: "page", mentionId: "m", threadId: "t", commentId: "c" } }],
  ["reply and mention destination", { kind: "comment_reply", destination: { pageId: "page", threadId: "t", commentId: "c", mentionId: "m" } }],
  ["reminder and mention destination", { kind: "reminder_due", destination: { pageId: "page", reminderId: "r", mentionId: "m" } }],
  ["reminder with only a thread destination", { kind: "reminder_due", destination: { pageId: "page", threadId: "t", commentId: "c" } }],
] as const)("rejects an event with %s in pending and resolve", (_reason, overrides) => {
  const event = { ...mention(now), ...overrides };
  expect(readResolved(JSON.stringify(event))).toBeUndefined();
  expect(readPending(JSON.stringify({ events: [event] }))).toBeUndefined();
});

it("rejects unknown registration and pending fields, duplicate categories, and identity in the unregistered state", () => {
  const valid = { status: "unregistered", available: true, categories: ["mention"] };
  expect(readRegistration(JSON.stringify(valid))).toEqual(valid);
  expect(readRegistration(JSON.stringify({ ...valid, future: true }))).toBeUndefined();
  expect(readRegistration(JSON.stringify({ ...valid, categories: ["mention", "mention"] }))).toBeUndefined();
  expect(readRegistration(JSON.stringify({ ...valid, installationId: messages.prepare.installationId }))).toBeUndefined();
  expect(readPending(JSON.stringify({ events: [], extra: null }))).toBeUndefined();
});

it.each([401, 503])("keeps the existing generic system banner if fetching pending fails with %i", async (status) => {
  const { device, posted } = center();
  const target = account();
  target.server.mockResolvedValueOnce({ status, body: JSON.stringify({ events: [mention(now)] }), headers: {} });
  posted.set("system-banner", { id: "system-banner", installationId: target.installationId, eventHandle: messages.alert.eventHandle, remote: true });
  const result = await fetchPending(target);
  if (result) await presentPending(device, target, result.events, now, () => now, { withdraw: true });
  expect(result).toBeUndefined();
  expect([...posted.keys()]).toEqual(["system-banner"]);
  expect(device.schedule).not.toHaveBeenCalled();
});

it("rechecks live state after pending, and reads the HTTP Date independently of the local clock", async () => {
  const target = account();
  const reply = { status: 200, body: JSON.stringify({ events: [mention(now)] }), headers: { date: new Date(now * 1000).toUTCString() } };
  target.server.mockResolvedValueOnce(reply);
  expect(await fetchPending(target)).toMatchObject({ serverTime: now, events: [mention(now)] });
  target.server.mockImplementationOnce(async () => {
    target.live.mockReturnValue(false);
    return reply;
  });
  expect(await fetchPending(target)).toBeUndefined();
});

it("waits for the server to attach the handle before scheduling a second alert", async () => {
  const { device, posted } = center();
  const target = account();
  const pending = { ...mention(now), eventHandle: null };
  const receipts = new Map([[messages.alert.eventHandle, { receivedAt: now, presented: true }]]);
  posted.set("system-banner", {
    id: "system-banner",
    installationId: target.installationId,
    eventHandle: messages.alert.eventHandle,
    remote: true,
    deliveredAt: now,
  });
  const options = { receipts, withdraw: true };
  expect(await presentPending(device, target, [pending], now, () => now, options)).toBe(false);
  expect(device.schedule).not.toHaveBeenCalled();
  expect(target.claim).not.toHaveBeenCalled();
  expect([...posted.keys()]).toEqual(["system-banner"]);
  expect(await presentPending(device, target, [mention(now)], now + 1, () => now + 1, options)).toBe(false);
  expect(target.claim).toHaveBeenCalledTimes(1);
  expect(await presentPending(device, target, [], now + 31, () => now + 31, options)).toBe(false);
  expect(posted.size).toBe(0);
});

it("validates the renewal time while allowing omission or null for a paused installation", () => {
  const valid = { status: "stale", available: true, categories: [], installationId: messages.prepare.installationId };
  expect(readRegistration(JSON.stringify(valid))).toBeDefined();
  expect(readRegistration(JSON.stringify({ ...valid, renewAt: null }))).toBeDefined();
  for (const renewAt of [String(now), now + 0.1, 0]) {
    expect(readRegistration(JSON.stringify({ ...valid, renewAt }))).toBeUndefined();
  }
});

it("does not withdraw delivery after a profile locks while the OS inventory is in flight", async () => {
  const { device, posted } = center();
  const target = account();
  posted.set("existing", { id: "existing", installationId: target.installationId });
  device.delivered = async () => {
    target.live.mockReturnValue(false);
    return [...posted.values()];
  };
  await presentPending(device, target, [], now, () => now, { withdraw: true });
  expect(posted.has("existing")).toBe(true);
});

it("checks the live account again after reading its delivery ledger", async () => {
  const { device } = center();
  const target = account();
  target.seen = async () => {
    target.live.mockReturnValue(false);
    return false;
  };
  expect(await presentPending(device, target, [mention(now)], now)).toBe(false);
  expect(target.copy).not.toHaveBeenCalled();
});

it("keeps local reminder reservations unclaimed and clears one that already got a system alert", async () => {
  const { device, posted, local } = center();
  const target = account();
  const event: PendingEvent = {
    ...mention(now),
    kind: "reminder_due",
    destination: { pageId: "page", reminderId: "reminder" },
  };
  const id = alertId(target.partition, eventKey(event));
  local.add(id);
  expect(await presentPending(device, target, [event], now)).toBe(false);
  expect(target.claim).not.toHaveBeenCalled();
  posted.set("remote", { id: "remote", installationId: target.installationId, eventHandle: messages.alert.eventHandle });
  expect(await presentPending(device, target, [event], now)).toBe(false);
  expect(target.claim).toHaveBeenCalledTimes(1);
  expect(local.size).toBe(0);
  expect(posted.has("remote")).toBe(true);
});
