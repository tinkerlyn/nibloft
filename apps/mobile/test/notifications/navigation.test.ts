import { expect, it, vi } from "vitest";
import type { AccountConnection } from "../../src/connection/types";
import { openNotificationTarget, queueNotificationTarget } from "../../src/notifications/navigation";

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "member" };
const account: AccountConnection = { identity, state: "online" };
const target = { account: identity, destination: { pageId: "page-a", reminderId: "reminder-a" } };

it("closes the space sheet before opening the notification page", () => {
  queueNotificationTarget(target);
  const events: string[] = [];
  openNotificationTarget(
    target,
    account,
    true,
    () => events.push("close sheet"),
    (id) => events.push(id),
  );
  expect(events).toEqual(["close sheet", "page-a"]);
});

it("leaves the sheet open when the notification is absent, belongs to another account, or cannot open here", () => {
  const close = vi.fn();
  const go = vi.fn();
  openNotificationTarget(undefined, account, true, close, go);
  openNotificationTarget(target, account, false, close, go);
  openNotificationTarget({ ...target, account: { ...identity, userId: "other" } }, account, true, close, go);
  openNotificationTarget(target, { ...account, recoveryPending: "sign_out" }, true, close, go);
  openNotificationTarget(target, { ...account, deletionIntent: "pending" }, true, close, go);
  expect(close).not.toHaveBeenCalled();
  expect(go).not.toHaveBeenCalled();
});
