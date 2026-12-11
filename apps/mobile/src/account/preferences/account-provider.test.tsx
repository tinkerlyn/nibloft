import { beforeEach, expect, it, vi } from "vitest";
import { accountKey } from "../../connection/types";
import { currentDateOrder, currentLocale, t } from "../../reuse/i18n";
import { initialPreferences } from "./model";

const setup = vi.hoisted(() => {
  const identity = { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "u" };
  let subscribed: (() => void) | undefined;
  const session = {
    subscribe: vi.fn((listener: () => void) => {
      subscribed = listener;
      return () => {};
    }),
    getSnapshot: vi.fn(),
    emit: () => subscribed?.(),
  };
  return {
    session,
    identity,
    systemScheme: "light" as "light" | "dark",
    presentation: undefined as unknown,
    setOptions: vi.fn(),
    render: () => {},
    snapshot: { ready: true, accounts: [{ identity, state: "online" }], profiles: [] },
  };
});

vi.mock("../../connection", () => ({
  accountKey: () => "account",
  useConnectionSnapshot: () => setup.snapshot,
}));
vi.mock("./runtime", () => ({
  emptyPreferenceView: () => ({ preferences: initialPreferences }),
  subscribeEmpty: () => () => {},
  PreferenceSession: vi.fn(),
}));
vi.mock("../../reminders/alerts", () => ({ startLocalReminderAlerts: vi.fn() }));
vi.mock("../../../modules/connection-keychain", () => ({ connectionKeychain: { preferredLanguages: () => ["fr-CA"] } }));
vi.mock("react-native", () => ({ Appearance: { setColorScheme() {} }, useColorScheme: () => setup.systemScheme }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ setOptions: setup.setOptions }) }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useContext: () => setup.presentation,
  useState: (initial: unknown) => [typeof initial === "function" ? new Map([["account", setup.session]]) : initial, vi.fn()],
  useEffect: () => {},
  useLayoutEffect: (effect: () => void) => effect(),
  useMemo: (make: () => unknown) => make(),
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (subscribe: (change: () => void) => void, snapshot: () => unknown) => {
    subscribe(() => setup.render());
    return snapshot();
  },
}));

const { ThemedStatusBar } = await import("../../navigation/ThemedStatusBar");
const { AccountProvider } = await import("./AccountProvider");
const render = () => AccountProvider({ children: null, restoredAccount: accountKey(setup.identity) });

beforeEach(() => {
  setup.snapshot.accounts = [{ identity: setup.identity, state: "online" }];
  setup.setOptions.mockClear();
});

it("binds the shared strings and date order to a live account preference subscription", () => {
  setup.render = () => {
    render();
  };
  setup.session.getSnapshot.mockReturnValue({ preferences: { ...initialPreferences, ready: true } });
  render();
  expect(t("account.profile")).toBe("Profile");
  expect(currentDateOrder()).toBe("mdy");
  setup.session.getSnapshot.mockReturnValue({
    preferences: { ...initialPreferences, ready: true, values: { ...initialPreferences.values, locale: "fr", dateOrder: "dmy" } },
  });
  setup.session.emit();
  expect(setup.session.subscribe).toHaveBeenCalled();
  expect(t("account.profile")).toBe("Profil");
  expect(currentDateOrder()).toBe("dmy");
});

it("uses the iPad's preferred language when signed out", () => {
  setup.snapshot.accounts = [];
  render();
  expect(currentLocale()).toBe("fr");
});

it("keeps an expired window on the account picker until its own account signs in again", () => {
  const second = { identity: { ...setup.identity, userId: "another-user" }, state: "online" };
  setup.session.getSnapshot.mockReturnValue({ preferences: { ...initialPreferences, ready: true } });
  setup.snapshot.accounts = [{ identity: setup.identity, state: "needs_sign_in" }, second];
  expect(render().props.value.account).toBeUndefined();
  setup.snapshot.accounts[0] = { identity: setup.identity, state: "online" };
  expect(render().props.value.account?.identity).toEqual(setup.identity);
});

it.each([
  ["dark", "light", "light"],
  ["light", "dark", "dark"],
] as const)("uses the manual %s theme on a %s iPad for the status bar", (theme, systemScheme, statusBarStyle) => {
  setup.systemScheme = systemScheme;
  setup.session.getSnapshot.mockReturnValue({ preferences: { ...initialPreferences, ready: true, theme } });
  setup.presentation = render().props.children.props.value;
  ThemedStatusBar({ children: null });
  expect(setup.setOptions).toHaveBeenCalledWith({ statusBarStyle });
});
