import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { SetupEntry } from "../../src/setup/SetupEntry";
import { ConnectionError } from "../../src/connection/errors";

const ui = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  connect: vi.fn(),
  status: vi.fn(),
  read: vi.fn(),
  submit: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: vi.fn(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const index = ui.cursor++;
    if (!(index in ui.slots)) ui.slots[index] = typeof initial === "function" ? initial() : initial;
    return [
      ui.slots[index],
      (value: unknown) => {
        ui.slots[index] = value;
      },
    ];
  },
}));
vi.mock("react-native", () => ({ View: "View" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  Choices: "Choices",
  SettingsButton: "SettingsButton",
  SettingsGroup: "SettingsGroup",
  SettingsInput: "SettingsInput",
  SettingsText: "SettingsText",
}));
vi.mock("../../src/connection", () => ({ connectServer: ui.connect, connection: { deviceSetupStatus: ui.status } }));
vi.mock("../../src/connection/runtime", () => ({}));
vi.mock("../../src/setup/native", () => ({ nativeSetup: async () => ({ store: { read: ui.read }, submit: ui.submit }) }));
vi.mock("../../src/setup/BrowserSetup", () => ({ BrowserSetup: "BrowserSetup" }));
vi.mock("../../src/spaces/useSpaceAdmin", () => ({ useAnnounce: vi.fn(), useRetryWait: () => 0 }));

const issuer = "https://notes.example.test";
const profile = { issuer, instanceId: "a".repeat(32) };
const owner = { name: "First owner", email: "owner@example.test", locale: "en" as const };
const form = { ...owner, password: "example password" };
const attempt = { key: "attempt-key", owner };
const props = { address: issuer, signIn: vi.fn(), signedIn: vi.fn(), onFormActive: vi.fn() };

type Props = {
  label?: string;
  children?: ReactNode;
  editable?: boolean;
  secureTextEntry?: boolean;
  mode?: { previous?: { key: string }; profile?: { instanceId: string } };
  onPress?: () => void;
  submit?: (input: typeof form, clear: () => void) => Promise<void>;
};
function elements(tree: ReactNode): ReactElement<Props>[] {
  if (!isValidElement<Props>(tree)) return [];
  return [tree, ...Children.toArray(tree.props.children).flatMap(elements)];
}
function render() {
  ui.cursor = 0;
  return elements(SetupEntry(props));
}
const label = (tree: ReactElement<Props>[], key: string) => tree.find(({ props }) => props.label === key)?.props;
const firstOwner = (tree: ReactElement<Props>[]) => tree.find(({ props }) => props.submit);

beforeEach(() => {
  vi.resetAllMocks();
  ui.slots = [];
  ui.connect.mockResolvedValue(profile);
  ui.read.mockResolvedValue(undefined);
});

it("renders native owner setup with a secure password field only on a fresh supporting server", async () => {
  ui.status.mockResolvedValue("native");
  label(render(), "mobileSetup.setUpServer")?.onPress?.();
  const element = await vi.waitFor(() => {
    const next = firstOwner(render());
    expect(next).toBeDefined();
    return next!;
  });
  const state = ui.slots;
  ui.slots = [];
  ui.cursor = 0;
  const fields = elements((element.type as (props: Props) => ReactNode)(element.props));
  expect(label(fields, "auth.name")?.editable).toBe(true);
  expect(label(fields, "auth.newPassword")?.secureTextEntry).toBe(true);
  ui.slots = state;
});

it("renders the browser handoff when device bootstrap is disabled", async () => {
  ui.status.mockResolvedValue("browser");
  label(render(), "mobileSetup.setUpServer")?.onPress?.();
  await vi.waitFor(() => expect(render().some(({ type }) => String(type) === "BrowserSetup")).toBe(true));
  expect(firstOwner(render())).toBeUndefined();
});

it("rechecks setup after an expired retry and renders Start over without claiming the server is configured", async () => {
  ui.read.mockResolvedValueOnce(attempt);
  ui.submit.mockRejectedValue(new ConnectionError("api_error", { status: 409, serverCode: "expired" }));
  ui.status.mockResolvedValue("native");
  label(render(), "mobileSetup.setUpServer")?.onPress?.();
  const element = await vi.waitFor(() => {
    const next = firstOwner(render());
    expect(next?.props.mode?.previous?.key).toBe(attempt.key);
    return next!;
  });
  const clearPassword = vi.fn();
  await element.props.submit?.(form, clearPassword);
  const resumed = render();
  expect(ui.status).toHaveBeenCalledWith(profile, expect.any(AbortSignal));
  expect(firstOwner(resumed)?.props.mode?.profile).toEqual(profile);
  expect(firstOwner(resumed)?.props.mode?.previous).toBeUndefined();
  expect(label(resumed, "mobileSetup.startOver")).toBeDefined();
  expect(label(resumed, "mobileAuth.signIn")).toBeUndefined();
  expect(clearPassword).toHaveBeenCalledOnce();
});
