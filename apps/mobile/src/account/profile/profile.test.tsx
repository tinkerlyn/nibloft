import { isValidElement, type ReactElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { SettingsButton, SettingsInput } from "../preferences/SettingsUI";
import { pickAvatar } from "./api";
import { ProfileSection } from "./ProfileSection";

const mocks = vi.hoisted(() => ({
  pick: vi.fn(),
  request: vi.fn(),
  identity: { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "user" },
  profile: { id: "user", name: "Original", email: "u@example.test", avatarUrl: "/api/users/user/avatar", role: "member" },
}));
vi.mock("../../../modules/connection-keychain", () => ({ connectionKeychain: { pickAccountFile: mocks.pick } }));
vi.mock("../../connection", async () => ({
  ...(await import("../../connection/errors")),
  connection: { forAccount: () => ({ request: mocks.request }) },
}));
vi.mock("../preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }),
}));
vi.mock("../preferences/SettingsUI", () => ({
  SettingsButton: () => null,
  SettingsText: () => null,
  SettingsInput: () => null,
  SettingsGroup: () => null,
  styles: {},
}));
vi.mock("react-native", () => ({ Image: "Image", Text: "Text", View: "View", StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: () => {},
  useMemo: (make: () => unknown) => make(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial?: unknown) => [initial === "" ? "Draft" : (initial ?? mocks.profile), vi.fn()],
}));

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

it("enforces the avatar limit even if the native picker returns oversized content", async () => {
  mocks.pick.mockResolvedValueOnce({ filename: "avatar.png", contentType: "image/png", base64: Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64") });
  await expect(pickAvatar()).rejects.toMatchObject({ code: "request_too_large" });
  mocks.pick.mockResolvedValueOnce({ filename: "avatar.png", contentType: "image/png", base64: "iVBORw0KGgo=" });
  await expect(pickAvatar()).resolves.toMatchObject({ filename: "avatar.png" });
});

it("disables profile editing offline and guards the event callbacks themselves", () => {
  mocks.pick.mockClear();
  const view = ProfileSection({ identity: mocks.identity, online: false, onProfile: vi.fn() });
  const nodes = elements(view);
  const input = nodes.find(({ type }) => type === SettingsInput);
  expect(input?.props.editable).toBe(false);
  const buttons = nodes.filter(({ type }) => type === SettingsButton);
  expect(buttons.map(({ props }) => props.label)).toEqual(["account.changePhoto", "common.remove", "common.save"]);
  expect(buttons.every(({ props }) => props.disabled)).toBe(true);
  for (const { props } of buttons) (props.onPress as () => void)();
  expect(mocks.request).not.toHaveBeenCalled();
  expect(mocks.pick).not.toHaveBeenCalled();
});
