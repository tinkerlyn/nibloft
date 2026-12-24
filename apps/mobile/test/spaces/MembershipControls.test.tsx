import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { MembershipControls } from "../../src/spaces/MembershipControls";
import { GrantForm, grantDraft } from "../../src/spaces/GrantForm";
import { spaceFailure } from "../../src/spaces/useSpaceAdmin";
import { ConnectionError } from "../../src/connection/errors";
import type { MembershipSnapshot } from "../../src/spaces/admin";

const ui = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0 }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: vi.fn(),
  useEffectEvent: (effect: unknown) => effect,
  useLayoutEffect: vi.fn(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => [ui.slots[ui.cursor++] ?? initial, vi.fn()],
}));
vi.mock("react-native", () => ({ View: "View" }));
vi.mock("../../src/design/SettingsList", () => ({ SettingsCell: "SettingsCell", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  styles: {},
  Choices: "Choices",
  SettingsButton: "SettingsButton",
  SettingsGroup: "SettingsGroup",
  SettingsInput: "SettingsInput",
  SettingsText: "SettingsText",
}));
vi.mock("../../src/security/SecurityUI", () => ({ SecurityRow: "SecurityRow", useDestructiveConfirmation: () => vi.fn() }));
const request = vi.fn();
vi.mock("../../src/connection", () => ({ connection: { pinAccount: async () => ({ request }) } }));
vi.mock("../../src/teams/discovery", () => ({ refreshTeams: vi.fn() }));
vi.mock("../../src/spaces/useSpaceAdmin", async (original) => ({
  ...(await original<typeof import("../../src/spaces/useSpaceAdmin")>()),
  useAnnounce: vi.fn(),
  useRetryWait: () => 0,
}));

const snapshot: MembershipSnapshot = {
  readAt: 1_800_000_000_000,
  members: [{ userId: "owner", name: "Owner", email: "owner@example.test", role: "owner" }],
  groups: [{ groupId: "team", name: "Group", role: "viewer", memberCount: 1 }],
};
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
type Props = Parameters<typeof MembershipControls>[0];
type ViewProps = {
  label?: string;
  detail?: string;
  value?: string;
  onPress?: () => void;
  choices?: { value: string }[];
  disabled?: boolean;
  children?: ReactNode;
};
function leaves(node: ReactNode): ReactElement<ViewProps>[] {
  if (!isValidElement<ViewProps>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(leaves)];
}
function render(overrides: Partial<Props> = {}, saved = snapshot) {
  ui.slots = [saved, overrides.online === false ? undefined : 0];
  ui.cursor = 0;
  const tree = leaves(
    MembershipControls({
      identity,
      scope: { space: "s", role: "owner", generation: "g", session: "s" },
      engine: {} as Props["engine"],
      online: true,
      canWrite: true,
      lookup: true,
      blocked: false,
      revision: 0,
      run: vi.fn(),
      edit: vi.fn(),
      cancel: vi.fn(),
      ...overrides,
    }),
  );
  return {
    labels: tree.map(({ props }) => props.label).filter(Boolean),
    text: (value: string) => tree.some(({ props }) => props.children === value),
    button: (value: string) => tree.find(({ props }) => props.label === value)?.props,
  };
}

it("reads cached membership offline and disables changes even if the scope used to be writable", () => {
  const view = render({ online: false, blocked: true });
  expect(view.button("Owner (common.you)")?.value).toBe("role.workspace.owner");
  expect(view.button("Group")?.onPress).toBeUndefined();
  expect(view.text("mobileSharing.asOf")).toBe(true);
  expect(view.button("workspace.leave")?.disabled).toBe(true);
  expect(view.button("workspace.addPerson")?.disabled).toBe(true);
});

it("protects the last owner and separates group access and older lookup capabilities", () => {
  const view = render({ lookup: false });
  expect(view.button("Owner (common.you)")?.detail).toContain("error.lastOwner");
  expect(view.button("Owner (common.you)")?.onPress).toBeUndefined();
  expect(view.button("workspace.leave")?.disabled).toBe(true);
  expect(view.button("workspace.addPerson")).toBeUndefined();
  expect(view.text("mobileSpaces.lookupUnavailable")).toBe(true);
  expect(view.button("Group")?.onPress).toBeDefined();
});

it.each(["viewer", "commenter", "editor"] as const)("shows group-only access for a %s without direct membership actions", (role) => {
  const view = render({ identity: { ...identity, userId: "other" }, scope: { space: "s", role, generation: "g", session: "s" } });
  expect(view.button("Group")?.onPress).toBeUndefined();
  expect(view.button("workspace.addPerson")).toBeUndefined();
  expect(view.button("workspace.leave")).toBeUndefined();
  expect(view.text("error.memberThroughGroup")).toBe(true);
});

it("lists owners first, orders names and retains the direct role for an edit", () => {
  const edit = vi.fn();
  const view = render(
    { edit },
    {
      ...snapshot,
      members: [
        { userId: "a", name: "Ada", email: "a@example.test", role: "commenter" },
        ...snapshot.members,
        { userId: "b", name: "Ben", email: "b@example.test", role: "owner" },
      ],
    },
  );
  expect(view.labels.filter((label) => ["Ada", "Ben", "Owner (common.you)"].includes(label!))).toEqual(["Ben", "Owner (common.you)", "Ada"]);
  expect(view.button("workspace.leave")?.disabled).toBe(false);
  view.button("Ada")!.onPress!();
  expect(edit).toHaveBeenCalledWith(expect.objectContaining({ kind: "member", role: "commenter", expectedRole: "commenter" }));
});

function grant(draft: Parameters<typeof GrantForm>[0]["draft"], disabled = false, saved = snapshot, choices?: { id: string; name: string }[]) {
  ui.slots = choices ? [{ snapshot: saved, choices }] : [];
  ui.cursor = 0;
  const run = vi.fn();
  const update = vi.fn();
  const tree = leaves(GrantForm({ draft, identity, space: "s", disabled, update, run, snapshot: saved, cancel: vi.fn() }));
  return { run, update, button: (label: string) => tree.find(({ props }) => props.label === label)?.props };
}

it("offers the restricted workspace picker without the legacy lookup and binds the selected grant to its team", () => {
  const team = { id: "research", grantsOnly: true };
  const scoped = { ...snapshot, team };
  const candidate = { id: "person", name: "Team member" };
  expect(render({ lookup: false }, scoped).button("workspace.addPerson")).toBeDefined();
  const change = { ...grantDraft("member", candidate), pickerTeam: team };
  const selected = grant(change, false, scoped, [candidate]);
  expect(selected.button("mobileSpaces.findPerson")).toBeUndefined();
  expect(selected.button("workspace.addPerson")?.choices).toEqual([{ value: "person", label: "Team member" }]);
  selected.button("common.add")!.onPress!();
  expect(selected.run).toHaveBeenCalledWith({ kind: "member", space: "s", grant: { id: "person", expectedRole: null, role: "viewer" }, pickerTeam: team });
  expect(grant(change, false, { ...scoped, team: { ...team, id: "different" } }, [candidate]).button("common.add")).toBeUndefined();
  expect(grant(grantDraft("member"), false, { ...scoped, team: { ...team, grantsOnly: false } }).button("mobileSpaces.findPerson")).toBeDefined();
});

it("only adds a matched existing account after explicit confirmation, defaulting to viewer", async () => {
  const draft = { ...grantDraft("member"), email: " Person@Example.com " };
  const form = grant(draft);
  request.mockResolvedValueOnce({ data: { user: { id: "person", name: "Person", email: "person@example.com" } } });
  form.button("mobileSpaces.findPerson")!.onPress!();
  await vi.waitFor(() => expect(form.update).toHaveBeenCalledOnce());
  expect(request).toHaveBeenCalledWith("/api/workspaces/s/member-lookup?email=person%40example.com", expect.objectContaining({ retryRead: false }));
  expect(form.run).not.toHaveBeenCalled();
  const found = grant(form.update.mock.calls[0]![0]);
  found.button("common.add")!.onPress!();
  expect(found.run).toHaveBeenCalledWith({ kind: "member", space: "s", grant: { id: "person", expectedRole: null, role: "viewer" } });
});

it("never offers a group ownership, and blocks conflicts and offline submissions", () => {
  const draft = { ...grantDraft("group", { id: "team", name: "Group" }, "viewer"), role: "commenter" as const };
  const form = grant(draft);
  expect(form.button("workspace.groupRoleOf")!.choices!.map(({ value }) => value)).toEqual(["editor", "commenter", "viewer"]);
  form.button("common.save")!.onPress!();
  expect(form.run).toHaveBeenCalledWith({ kind: "group", space: "s", grant: { id: "team", expectedRole: "viewer", role: "commenter" } });
  expect(grant({ ...draft, expectedRole: "editor" }).button("common.save")).toBeUndefined();
  const offline = grant(draft, true);
  offline.button("common.save")!.onPress!();
  expect(offline.run).not.toHaveBeenCalled();
});

it.each(["unknown_person", "user_not_found", "guest_not_member"])("keeps %s neutral", (serverCode) => {
  expect(spaceFailure(new ConnectionError("api_error", { serverCode }), "mobileSpaces.membersReadFailed").message).toBe("mobileSpaces.noMatch");
});
