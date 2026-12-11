import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { MembershipControls } from "../../src/spaces/MembershipControls";
import type { MembershipSnapshot } from "../../src/spaces/admin";

const ui = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0 }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: vi.fn(),
  useState: (initial: unknown) => [ui.slots[ui.cursor++] ?? initial, vi.fn()],
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  Choices: "Choices",
  SettingsButton: "SettingsButton",
  SettingsGroup: "SettingsGroup",
  SettingsInput: "SettingsInput",
  SettingsText: "SettingsText",
}));
vi.mock("../../src/security/SecurityUI", () => ({ SecurityRow: "SecurityRow", useDestructiveConfirmation: () => vi.fn() }));
vi.mock("../../src/connection", () => ({ connection: {} }));
vi.mock("../../src/spaces/useSpaceAdmin", () => ({ useAnnounce: vi.fn(), useRetryWait: () => 0, spaceFailure: vi.fn() }));

const snapshot: MembershipSnapshot = {
  readAt: 1_800_000_000_000,
  members: [{ userId: "owner", name: "Owner", email: "owner@example.test", role: "owner" }],
  groups: [{ groupId: "team", name: "Group", role: "viewer", memberCount: 1 }],
};
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
type Props = Parameters<typeof MembershipControls>[0];
type ViewProps = { label?: string; disabled?: boolean; children?: ReactNode };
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
      ...overrides,
    }),
  );
  return {
    text: (value: string) => tree.some(({ props }) => props.children === value),
    button: (value: string) => tree.find(({ props }) => props.label === value)?.props,
  };
}

it("reads cached membership offline and disables changes even if the scope used to be writable", () => {
  const view = render({ online: false, blocked: true });
  expect(view.text("Owner (common.youLower)")).toBe(true);
  expect(view.text("Group")).toBe(true);
  expect(view.text("mobileSharing.asOf")).toBe(true);
  expect(view.button("workspace.leave")?.disabled).toBe(true);
  expect(view.button("workspace.removeGroup")?.disabled).toBe(true);
});

it("protects a sole owner and hides group controls for a non-owner", () => {
  const owner = render();
  expect(owner.text("error.lastOwner")).toBe(true);
  expect(owner.button("workspace.leave")?.disabled).toBe(true);
  expect(owner.button("workspace.removeGroup")?.disabled).toBe(false);
  const viewer = render({ identity: { ...identity, userId: "viewer" }, scope: { space: "s", role: "viewer", generation: "g", session: "s" } });
  expect(viewer.text("Group")).toBe(true);
  expect(viewer.button("workspace.removeGroup")).toBeUndefined();
});
