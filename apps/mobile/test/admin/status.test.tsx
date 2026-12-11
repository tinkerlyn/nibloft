import { isValidElement } from "react";
import { expect, it, vi } from "vitest";
import { adminError, AdminReadStatus, Handoff } from "../../src/admin/AdminUI";
import { AdminSession } from "../../src/admin/session";
import { apiError } from "../../src/connection/errors";
import { tIn } from "../../src/reuse/i18n";

const open = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), useState: () => [false, vi.fn()] }));
vi.mock("react-native", () => ({ AccessibilityInfo: {}, Linking: { openURL: open }, View: "View" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: tIn.bind(null, "en") }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsButton: "SettingsButton", SettingsText: "SettingsText" }));
vi.mock("../../src/security/SecurityUI", () => ({ useSecurityDate: () => (value: string) => value.slice(0, 10) }));

it("distinguishes known server refusals from a successful change", () => {
  const t = tIn.bind(null, "en");
  expect(adminError(apiError(409, { error: "last_admin" }), t)).toBe("The server refused the request. There must be at least one active administrator.");
  expect(adminError(apiError(409, { error: "self_disable" }), t)).toBe("The server refused the request. You can't disable your own account.");
});

it("shows a dated snapshot while offline and tells the reader when nothing was loaded", () => {
  const render = (snapshot?: { at: number; value: string[] }) => {
    const tree = AdminReadStatus({ online: false, snapshot, loading: false, refresh: vi.fn() });
    return tree.props.children.flatMap((item: unknown) => (isValidElement<{ children: string }>(item) ? [item.props.children] : []));
  };
  expect(render({ value: ["Retained account"], at: Date.parse("2026-01-02T00:00:00Z") })).toContain(tIn("en", "mobileSharing.asOf", { date: "2026-01-02" }));
  expect(render()).toContain("Open this section online to load its data.");
});

it("opens handoffs under the selected account's issuer and rejects another origin", () => {
  vi.stubGlobal("__DEV__", false);
  try {
    const identity = { issuer: "https://nibloft.example/instance", instanceId: "a".repeat(32), userId: "me" };
    const unexpected = () => Promise.reject(new Error("Unexpected request"));
    const session = new AdminSession(identity, unexpected, unexpected, () => true, vi.fn());
    const press = (path: string) => Handoff({ session, online: true, path, detail: "Security controls" }).props.children[1].props.onPress();
    press("/admin/users");
    press("https://another.example/admin/users");
    expect(open).toHaveBeenCalledExactlyOnceWith("https://nibloft.example/instance/admin/users");
  } finally {
    vi.unstubAllGlobals();
  }
});
