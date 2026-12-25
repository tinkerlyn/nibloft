import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import type { ShareAttempt, SharingFailure } from "../../src/sharing/operation";
import { SharingSheet } from "../../src/sharing/SharingSheet";
import { groups, pageId, shareList } from "./fixtures";

const ui = vi.hoisted(() => ({
  announce: vi.fn(),
  alert: vi.fn(),
  send: vi.fn(),
  discard: vi.fn(),
  retry: vi.fn(),
  mockSharing: vi.fn(),
  share: vi.fn(),
  lookup: true,
  email: " GUEST@Example.TEST ",
  state: 0,
  cleanups: [] as (() => void)[],
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) ui.cleanups.push(cleanup);
  },
  useMemo: (make: () => unknown) => make(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const index = ui.state++;
    return [index === 2 ? true : index === 3 ? ui.email : initial, vi.fn()];
  },
}));
vi.mock("expo-crypto", () => ({ getRandomValues: vi.fn() }));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: ui.announce },
  Alert: { alert: ui.alert },
  ScrollView: "ScrollView",
  Share: { share: ui.share },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("../../modules/shell", () => ({ copyShellLink: vi.fn() }));
vi.mock("../../src/design/Sheet", () => ({ Sheet: "Sheet" }));
vi.mock("../../src/design/SettingsList", () => ({ SettingsCell: "SettingsCell", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({
    account: { identity: { issuer: "https://notes.example.test" } },
    profile: { profile: { descriptor: { operations: { sharing: { emailLookup: ui.lookup } } } } },
  }),
  useAccountPresentation: () => ({ scheme: "light", locale: "en", dateOrder: null, t: tIn.bind(null, "en") }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  SettingsButton: "SettingsButton",
  SettingsInput: "SettingsInput",
  SettingsText: "SettingsText",
  styles: {},
}));
vi.mock("../../src/connection", () => ({ connection: {} }));
vi.mock("../../src/teams/discovery", () => ({ refreshTeams: vi.fn() }));
vi.mock("../../src/sharing/native", () => ({ SharingMenu: "SharingMenu" }));
vi.mock("../../src/sharing/useSharing", () => ({ useSharing: ui.mockSharing }));

type ElementProps = {
  label?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
  disabled?: boolean;
  configuration?: string;
  children?: unknown;
};

function render({
  waiting,
  busy = false,
  lookup = true,
  restricted = false,
}: {
  waiting?: Partial<ShareAttempt>;
  busy?: boolean;
  lookup?: boolean;
  restricted?: boolean;
} = {}) {
  ui.state = 0;
  ui.lookup = lookup;
  ui.mockSharing.mockReturnValue({
    snapshot: { list: restricted ? { ...shareList, team: { id: "team", grantsOnly: true } } : shareList, readAt: 123 },
    groupChoices: { groups, members: restricted ? [{ id: "team-member", name: "Team member" }] : undefined },
    manage: true,
    live: true,
    busy,
    waiting,
    write: { attempt: waiting, failure: waiting?.failure },
    send: ui.send,
    discard: ui.discard,
    retry: ui.retry,
  });

  const root = SharingSheet({
    pageId,
    title: "Test page",
    accountId: "owner",
    client: {} as never,
    cache: {} as never,
    permission: { role: "full", guest: false, online: true },
    sync: async () => {},
    close: () => {},
  });
  const result: { type: unknown; props: ElementProps }[] = [];
  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isValidElement<ElementProps>(value)) {
      const { type, props } = value;
      // Render the sheet's own controls while leaving native views as leaf components.
      if (typeof type === "function" && ["Failure", "Menu"].includes(type.name)) {
        visit((type as (props: ElementProps) => unknown)(props));
      } else {
        result.push({ type, props });
        visit(props.children);
      }
    }
  }
  visit(root);
  return {
    button(label: string) {
      return result.find(({ type, props }) => type === "SettingsButton" && props.label === label)?.props;
    },
    row(label: string) {
      return result.find(({ type, props }) => type === "SettingsRow" && props.label === label)?.props;
    },
    emailMenu(label = "Access") {
      const menu = result.find(({ type, props }) => type === "SharingMenu" && JSON.parse(props.configuration!).label === label);
      return JSON.parse(menu!.props.configuration!);
    },
  };
}

afterEach(() => {
  for (const cleanup of ui.cleanups.splice(0).reverse()) cleanup();
  vi.resetAllMocks();
});

const uncertain = { message: "mobileSharing.writeUncertain", retry: "write" } satisfies SharingFailure;

it.each([
  [{ kind: "group", id: "research", role: "editor" }, "Research Team", "Your change to Research Team (Can edit)"],
  [{ kind: "removePerson", id: "editor" }, "Amara Osei", "Removing access for Amara Osei"],
  [{ kind: "invite", email: "first@example.test", role: "viewer" }, "first@example.test", "The invitation to first@example.test"],
  [{ kind: "withdraw", id: "invitation" }, "first@example.test", "Cancelling the invitation to first@example.test"],
] as const)("names and announces the stored waiting change $0.kind", (change, recipientName, expected) => {
  const view = render({ waiting: { change, recipientName, failure: uncertain } });
  expect(ui.announce).toHaveBeenCalledWith(expect.stringContaining(expected));
  expect(view.button("Share")?.disabled).toBe(true);
  const discard = view.button("Discard waiting change");
  expect(discard?.accessibilityLabel).toBe("Discard waiting change");
  discard?.onPress?.();
  expect(ui.discard).toHaveBeenCalledOnce();
});

it("names an invitation resolved to a person as a grant with the chosen role", () => {
  render({
    waiting: {
      change: { kind: "invite", email: "found@example.test", role: "full" },
      wireChange: { kind: "person", id: "found", role: "full" },
      recipientName: "Found Member",
      failure: uncertain,
    },
  });
  expect(ui.announce).toHaveBeenCalledWith(expect.stringContaining("Your change to Found Member (Full access)"));
});

it("explains a long quota delay and lets the user discard without waiting", () => {
  const waiting = {
    change: { kind: "removeGroup", id: "study" },
    recipientName: "Study Group",
    failure: { message: "mobileSharing.rateLimited", retry: "write", retryAfter: Date.now() + 2_500_000_000 },
  } satisfies Partial<ShareAttempt>;
  const view = render({ waiting });
  expect(view.button("Try again")?.disabled).toBe(true);
  expect(view.button("Discard waiting change")?.onPress).toBeTypeOf("function");
  expect(ui.announce).toHaveBeenCalledWith(expect.stringContaining("Try again when the wait ends."));
  expect(render({ waiting, busy: true }).button("Discard waiting change")).toBeUndefined();
  expect(render({ waiting: { ...waiting, sending: true } }).button("Discard waiting change")).toBeUndefined();
});

it("asks before replacing a pending invitation and decline sends nothing", async () => {
  ui.send.mockResolvedValue(true);
  const { button } = render();
  button("Share")?.onPress?.();
  expect(ui.alert).toHaveBeenCalledExactlyOnceWith("An invitation is pending. Send a new one?", "The earlier link stops working.", [
    expect.objectContaining({ style: "cancel" }),
    expect.objectContaining({ style: "destructive", onPress: expect.any(Function) }),
  ]);
  expect(ui.send).not.toHaveBeenCalled();
  const [, , [decline, approve]] = ui.alert.mock.calls[0]!;
  decline.onPress?.();
  expect(ui.send).not.toHaveBeenCalled();
  approve.onPress();
  expect(ui.send).toHaveBeenCalledExactlyOnceWith({ kind: "invite", email: "guest@example.test", role: "viewer", replaceInvitationId: "invitation" });
});

it("offers the existing member roles for scoped email sharing and guest roles for legacy invitations", () => {
  expect(
    render()
      .emailMenu()
      .options.map(({ id }: { id: string }) => id),
  ).toEqual(["full", "editor", "commenter", "viewer"]);
  expect(
    render({ lookup: false })
      .emailMenu()
      .options.map(({ id }: { id: string }) => id),
  ).toEqual(["editor", "commenter", "viewer"]);
});

it("offers the team person picker and a policy-permitted guest invitation in a restricted share", () => {
  const view = render({ restricted: true });
  expect(view.emailMenu("Add a person…").options).toEqual([{ id: "team-member", label: "Team member", selected: false }]);
  expect(view.button("Share")).toBeUndefined();
  expect(view.button("Send the invitation")).toBeDefined();
  expect(view.emailMenu().options.map(({ id }: { id: string }) => id)).toEqual(["editor", "commenter", "viewer"]);
});

it("offers the page's link to copy or hand to the system share sheet", () => {
  ui.share.mockResolvedValue({});
  const view = render();
  expect(view.row("Copy link")).toBeDefined();
  view.row("Share…")?.onPress?.();
  expect(ui.share).toHaveBeenCalledExactlyOnceWith({ url: `https://notes.example.test/page/${encodeURIComponent(pageId)}`, title: "Test page" });
});
