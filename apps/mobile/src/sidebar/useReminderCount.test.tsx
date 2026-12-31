import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { inboxBadge, type Inbox } from "../notices/model";
import type { SyncEngine } from "../sync";
import { useReminderCount } from "./useReminderCount";

const icon = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("react-native", () => ({ AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("../../modules/notifications", () => ({ notifications: { setBadge: icon } }));

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});

const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};

it("puts the number of the bell on the app's icon: what is unread, and reminders that are due", async () => {
  const times = { came: "2026-12-30T10:00:00.000Z", read: false, laterUntil: null, doneAt: null };
  const item = (id: string, kind: string, more = {}) => ({ notice: { id, kind, ...times, ...more } });
  let inbox = {
    items: [
      item("new", "assigned"),
      item("read", "status", { read: true }),
      item("due", "reminder"),
      item("later", "comment", { laterUntil: "2099-01-01T00:00:00.000Z" }),
      item("done", "mention", { doneAt: times.came }),
    ],
  } as unknown as Inbox;
  let changed = () => undefined as void;
  const engine = {
    readInbox: async () => inbox,
    subscribeDiscussion: (listener: () => void) => {
      changed = listener;
      return () => undefined;
    },
  } as unknown as SyncEngine;
  let bell = 0;
  function Bell({ shown = true }: { shown?: boolean }) {
    bell = useReminderCount(shown ? engine : undefined);
    return null;
  }
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  await act(async () => root.render(<Bell />));
  expect(inboxBadge(inbox, Date.now()).count).toBe(2);
  expect(bell).toBe(2);
  expect(icon.mock.calls).toEqual([[2]]);
  await act(async () => changed());
  expect(icon).toHaveBeenCalledTimes(1);
  inbox = { ...inbox, items: [] };
  await act(async () => changed());
  expect([bell, icon.mock.lastCall]).toEqual([0, [0]]);

  // Without the bell, the icon has no number either.
  inbox = { ...inbox, items: [item("new", "assigned")] } as unknown as Inbox;
  await act(async () => changed());
  expect([bell, icon.mock.lastCall]).toEqual([1, [1]]);
  await act(async () => root.render(<Bell shown={false} />));
  expect([bell, icon.mock.lastCall]).toEqual([0, [0]]);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
