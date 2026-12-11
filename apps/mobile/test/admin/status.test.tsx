import { isValidElement } from "react";
import { expect, it, vi } from "vitest";
import { adminError, AdminReadStatus } from "../../src/admin/AdminUI";
import { apiError } from "../../src/connection/errors";
import { tIn } from "../../src/reuse/i18n";

vi.mock("react-native", () => ({ AccessibilityInfo: {}, Linking: {}, View: "View" }));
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
