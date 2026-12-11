import { isValidElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { AuditLog } from "../../src/admin/audit/AuditLog";
import { emptyFilters } from "../../src/admin/audit/api";
import { Accounts, Guests } from "../../src/admin/people/People";
import { Invitations } from "../../src/admin/people/Invitations";
import { AdminSession } from "../../src/admin/session";
import type { AdminSectionProps } from "../../src/admin/sections";
import { tIn } from "../../src/reuse/i18n";
import type { AccountRequest } from "../../src/security/request";

const ui = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  values: new Map<string, unknown>(),
  latest: new Map<string, unknown>(),
  alert: vi.fn(),
  change: vi.fn(),
  load: vi.fn(),
  share: vi.fn().mockResolvedValue({}),
  confirm: vi.fn(),
  snapshot: true,
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useMemo: (make: () => unknown) => make(),
  useCallback: (callback: unknown) => callback,
  useLayoutEffect: (effect: () => void) => effect(),
  useState: (initial: unknown) => {
    const key = ui.cursor++;
    if (!(key in ui.slots)) ui.slots[key] = initial;
    return [
      ui.slots[key],
      (next: unknown) => {
        ui.slots[key] = next;
      },
    ];
  },
}));
vi.mock("react-native", () => ({
  Share: { share: ui.share },
  Alert: { alert: ui.alert },
  View: "View",
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: tIn.bind(null, "en") }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  Choices: "Choices",
  SettingsButton: "SettingsButton",
  SettingsGroup: "SettingsGroup",
  SettingsInput: "SettingsInput",
  SettingsText: "SettingsText",
  styles: {},
}));
vi.mock("../../src/security/SecurityUI", () => ({
  CopySecret: "CopySecret",
  SecretText: "SecretText",
  SecurityRow: "SecurityRow",
  useDestructiveConfirmation: () => ui.confirm,
  useSecurityDate: () => (value: string) => value.slice(0, 10),
}));
vi.mock("../../src/storage/expo", () => ({ expoReplicaFiles: {} }));
vi.mock("../../src/admin/AdminUI", () => ({
  AdminFeedback: "AdminFeedback",
  AdminReadStatus: "AdminReadStatus",
  AdminWriteStatus: "AdminWriteStatus",
  Handoff: "Handoff",
  adminError: String,
}));
vi.mock("../../src/admin/resource", () => ({
  useAdminBusy: () => false,
  useAdminChange: ({ online }: AdminSectionProps) => ({ change: ui.change, disabled: !online }),
  useAdminResource: (_session: AdminSession, _online: boolean, key: string) => {
    const snapshot = ui.snapshot ? { at: 1, value: ui.values.get(key) } : undefined;
    return {
      snapshot,
      resource: {
        get snapshot() {
          if (!ui.latest.has(key)) return snapshot;
          return { value: ui.latest.get(key), at: 2 };
        },
      },
      loading: false,
      load: ui.load,
    };
  },
}));

const identity = { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "me" };
const issuer = "https://nibloft.example";
const signal = new AbortController().signal;
const emptyResponse = async (): Promise<never> => {
  throw new Error("Unexpected request");
};
const me = { id: "me", name: "Admin", email: "admin@example.test", role: "admin", disabled: false };
const member = { id: "member", name: "Colleague", email: "member@example.test", role: "member", disabled: true };
const guest = {
  id: "guest",
  name: "Guest",
  email: "guest@example.test",
  role: "guest",
  disabled: false,
  pages: [{ id: "p", title: "Shared project", role: "viewer" }],
};

type Section = (props: AdminSectionProps) => unknown;
type Element = {
  label?: string;
  children?: unknown;
  disabled?: boolean;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  value?: string;
  path?: string;
};

function render(section: Section, online = true, request: AccountRequest = emptyResponse) {
  ui.cursor = 0;
  const session = new AdminSession(identity, request, emptyResponse, () => online, vi.fn());
  const tree = section({ online, session, stepUp: emptyResponse });
  const leaves: { type: unknown; props: Element }[] = [];
  const text: string[] = [];
  function visit(value: unknown) {
    if (Array.isArray(value)) value.forEach(visit);
    else if (isValidElement<Element>(value)) {
      if (typeof value.type === "function" && value.type.name === "People") {
        visit((value.type as unknown as Section)(value.props as unknown as AdminSectionProps));
      } else {
        leaves.push({ type: value.type, props: value.props });
        visit(value.props.children);
      }
    } else if (typeof value === "string") text.push(value);
  }
  visit(tree);
  return {
    text,
    element: (type: string) => leaves.find((leaf) => leaf.type === type)?.props,
    button: (label: string) => leaves.find(({ type, props }) => type === "SettingsButton" && (props.accessibilityLabel ?? props.label) === label)?.props,
  };
}

beforeEach(() => {
  ui.slots = [];
  ui.values = new Map<string, unknown>([
    ["accounts", [me, member]],
    ["guests", [guest]],
    ["invitations", [{ id: "invite", role: "member", email: "guest@example.test", expiresAt: "2000-01-02T00:00:00Z", createdAt: "2000-01-01T00:00:00Z" }]],
    ["audit-actors", [{ id: me.id, name: me.name, email: me.email }]],
    [
      "audit-events",
      {
        filters: { ...emptyFilters, actorId: me.id, action: "user.role_changed", from: "2026-01-01" },
        next: "cursor",
        events: [
          {
            id: "change",
            action: "user.role_changed",
            createdAt: "2026-01-01",
            actor: me,
            target: { label: member.name },
            details: { from: "member", to: "admin" },
          },
        ],
      },
    ],
  ]);
  ui.snapshot = true;
  ui.latest.clear();
  vi.clearAllMocks();
});

it("renders each account's role and status with named, safeguarded actions", () => {
  const view = render(Accounts);
  expect(view.text).toContain("Admin · Active · You");
  expect(view.text).toContain("Member · Disabled");
  expect(view.button("Make a member · Admin")).toMatchObject({ disabled: true, accessibilityHint: "There must be at least one active administrator." });
  expect(view.button("Disable · Admin")).toMatchObject({ disabled: true });
  view.button("Enable · Colleague")?.onPress?.();
  expect(ui.change).toHaveBeenCalledOnce();
  const after = render(Accounts, false);
  expect(after.button("Enable · Colleague")).toMatchObject({ disabled: true });
  expect(after.element("AdminReadStatus")).toMatchObject({ online: false, snapshot: { at: 1 } });
  expect(view.element("Handoff")).toHaveProperty("path", "/admin/users");
});

it("shows guest page grants and confirms conversion to a member", () => {
  const view = render(Guests);
  expect(view.text).toContain("Shared project · Can view");
  expect(view.element("Handoff")).toHaveProperty("path", "/admin/guests");
  view.button("Make a member · Guest")?.onPress?.();
  expect(ui.confirm).toHaveBeenCalledExactlyOnceWith("Make a member", expect.stringContaining("get a space of their own"), expect.any(Function));
  expect(ui.change).not.toHaveBeenCalled();
  ui.confirm.mock.calls[0][2]();
  expect(ui.change).toHaveBeenCalledOnce();
});

it("shows the invitation secret once, exposes copy and share, and clears it on Done", async () => {
  const initial = render(Invitations);
  expect(initial.text).toContain("Expired on 2000-01-02");
  initial.button("Create link")?.onPress?.();
  expect(ui.change).toHaveBeenCalledOnce();
  const url = issuer + "/invite/once";
  const onSaved = ui.change.mock.calls[0][2];
  onSaved({ url, emailed: false });
  const issued = render(Invitations);
  expect(issued.text).toContain(url);
  expect(issued.element("CopySecret")).toMatchObject({ value: url });
  issued.button("Share link")?.onPress?.();
  expect(ui.share).toHaveBeenCalledExactlyOnceWith({ url });
  await Promise.resolve();
  await Promise.resolve();
  issued.button("Done")?.onPress?.();
  expect(ui.alert).toHaveBeenCalledWith("Discard link", expect.stringContaining("retrieve it again"), expect.any(Array));
  expect(render(Invitations).text).toContain(url);
  ui.alert.mock.calls[0][2][1].onPress();
  expect(render(Invitations).text).not.toContain(url);
  expect(render(Invitations, false).button("Revoke · guest@example.test")?.disabled).toBe(true);
});

it("shows a loaded audit page and carries its applied filters and cursor into the next page", async () => {
  const requested = vi.fn();
  const request: AccountRequest = async <T,>(path: string) => {
    requested(path);
    return { status: 200, notModified: false, data: { events: [], next: null } as T };
  };
  const view = render(AuditLog, true, request);
  expect(view.text).toContain("Role changed");
  expect(view.text).toContain("Colleague");
  expect(view.text).toContain(tIn("en", "audit.detail.roleChange", { from: "Member", to: "Admin" }));
  view.button("Show more")?.onPress?.();
  const read = ui.load.mock.calls[0][0];
  const next = await read(signal);
  expect(next.events).toHaveLength(1);
  const query = new URL(requested.mock.calls[0][0], issuer).searchParams;
  expect(query.get("before")).toBe("cursor");
  expect(query.get("actorId")).toBe("me");
  expect(query.get("action")).toBe("user.role_changed");
  expect(query.get("from")).toBe("2026-01-01");
  const offline = render(AuditLog, false, request);
  expect(offline.button("Export as CSV")?.disabled).toBe(true);
  expect(offline.button("Show more")?.disabled).toBe(true);
});

it("checks a stale membership row again before dispatch", () => {
  const view = render(Accounts);
  view.button("Enable · Colleague")?.onPress?.();
  const preflight = ui.change.mock.calls[0][3];
  expect(preflight()).toBe(true);
  ui.latest.set("accounts", [me, { ...member, disabled: false }]);
  expect(preflight()).toBe(false);
  ui.latest.set("accounts", [me, { ...member, role: "admin" }]);
  expect(preflight()).toBe(false);
  ui.latest.set("accounts", [me]);
  expect(preflight()).toBe(false);
});

it("warns that disabling signs the account out and confirms changing the current administrator's role", () => {
  ui.values.set("accounts", [me, { ...member, disabled: false, role: "admin" }]);
  const view = render(Accounts);
  view.button("Disable · Colleague")?.onPress?.();
  view.button("Make a member · Admin")?.onPress?.();
  expect(ui.confirm.mock.calls[0].slice(0, 2)).toEqual(["Disable", "Disable Colleague and sign them out of their active sessions?"]);
  expect(ui.confirm.mock.calls[1].slice(0, 2)).toEqual(["Make a member", "Change your role to member? You’ll lose access to Administration."]);
  expect(ui.change).not.toHaveBeenCalled();
  ui.confirm.mock.calls[0][2]();
  ui.confirm.mock.calls[1][2]();
  expect(ui.change).toHaveBeenCalledTimes(2);
});
