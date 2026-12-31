// The switches of the account's settings for notices: which kinds come by e-mail, and what one watches by itself. How they are kept and sent: views.test.ts.
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initialPreferences, type Field, type Notice } from "../../src/account/preferences/model";
import { nativeRoot } from "../database/native-tree";

vi.mock("react", async () => (await import("./screens")).web());
vi.mock("react-native", async () => (await import("./screens")).reactNative());
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true, useLinkTo: () => vi.fn() }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../src/connection", () => ({ connection: {}, ConnectionError: class extends Error {} }));
vi.mock("../../src/account/profile/api", () => ({ profileApi: vi.fn() }));
vi.mock("../../src/account/profile/current", () => ({ useAccountProfile: () => ({ profile: undefined, authorization: 1, requiresProfile: false }) }));
vi.mock("../../src/account/preferences/sync", () => ({ accountJson: vi.fn() }));
vi.mock("../../src/account/preferences/AccountProvider", async () => ({
  ...(await (await import("./screens")).presentation()),
  useAccountPreferences: () => ({ view: { preferences, store: {} }, session: { edit } }),
}));
// A group draws a cell for each row it gets, as the real one does.
vi.mock("../../src/account/preferences/SettingsUI", async () => {
  const { native } = await import("../database/native-tree");
  const { rows } = await vi.importActual<typeof import("../../src/design/SettingsList")>("../../src/design/SettingsList");
  const { createElement } = await import("react");
  const Cell = native("Cell");
  return {
    SettingsGroup: ({ children }: { children: ReactNode }) => rows(children).map((row, key) => createElement(Cell, { key }, row)),
    SettingsText: native("Text"),
    SettingsButton: native("Action"),
    SettingsSwitch: native("Switch"),
    styles: {},
  };
});
vi.mock("../../src/notifications/navigation", () => ({ queueNotificationTarget: vi.fn(), setNotificationNotice: vi.fn() }));
vi.mock("../../src/notifications/NotificationSettings", () => ({ NotificationSettings: () => null }));
vi.mock("../../src/notices/watching/views/WatchedViews", () => ({ WatchedViews: () => null }));

const { SignedInSettings } = await import("../../src/account/preferences/SettingsModel");
const { EmailsPane } = await import("../../src/account/preferences/sections/EmailsPane");
const { NotificationsPane } = await import("../../src/account/preferences/sections/NotificationsPane");

const identity = { issuer: "https://one.example", instanceId: "a".repeat(32), userId: "me" };
const edit = vi.fn(async () => {});
const watch = ["watch.created", "watch.assigned", "watch.commented", "watch.mentioned"] as Field[];
let preferences = initialPreferences;
let root: ReturnType<typeof nativeRoot>;
const all = (kind: string) => root.container.all().filter((element) => element.kind === kind);
const labels = () => all("Switch").map(({ props }) => props.label);
const show = (pane: ReactNode, more: { served?: Field[]; notices?: Partial<Record<Field, Notice>> } = {}) => {
  preferences = { ...initialPreferences, ready: true, ...more };
  return root.render(
    <SignedInSettings identity={identity} online={false} onSignedOut={() => {}}>
      {pane}
    </SignedInSettings>,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  root = nativeRoot();
});
afterEach(() => root.unmount());

it("has a row for the text above and for each switch, and one more only for a switch that has something to say", async () => {
  await show(<NotificationsPane />, { served: watch });
  expect(labels()).toEqual(["create", "are assigned to", "comment on", "are mentioned in"]);
  expect(all("Cell")).toHaveLength(5);
  await show(<NotificationsPane />, { served: watch, notices: { "watch.commented": "conflict" } });
  expect(all("Cell")).toHaveLength(6);
  await show(<EmailsPane />, { served: ["email.assigned", "email.watched"] });
  expect(labels()).toHaveLength(5);
  expect(all("Cell")).toHaveLength(6);
});

it("changes the kind whose switch it is", async () => {
  await show(<NotificationsPane />, { served: watch });
  await act(async () => all("Switch")[2]!.props.onChange(false));
  await show(<EmailsPane />, { served: ["email.assigned", "email.watched"] });
  await act(async () =>
    all("Switch")
      .find(({ props }) => props.label === "Comments and changes of what you watch")!
      .props.onChange(true),
  );
  expect(edit.mock.calls).toEqual([[{ field: "watch.commented", value: false }], [{ field: "email.watched", value: true }]]);
});

it("offers of an older server only the three kinds of e-mail that it has, and nothing about watching", async () => {
  await show(<EmailsPane />);
  expect(labels()).toHaveLength(3);
  await show(<NotificationsPane />);
  expect(labels()).toEqual([]);
  expect(all("Cell")).toEqual([]);
});
