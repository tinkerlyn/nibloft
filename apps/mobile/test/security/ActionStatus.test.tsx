import { isValidElement, type ReactElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import { ActionStatus } from "../../src/security/SecurityUI";

vi.mock("react-native", () => ({
  AccessibilityInfo: {},
  Alert: {},
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("../../src/design/PageAction", () => ({ PageMenu: "PageMenu" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", locale: "en", dateOrder: null, t: tIn.bind(null, "en") }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsButton: "SettingsButton", SettingsText: "SettingsText", styles: {} }));

type Status = Parameters<typeof ActionStatus>[0]["action"];
const status = (fields: Partial<Status>) => ({ run: vi.fn(), notify: vi.fn(), ...fields }) as Status;
const text = (node: ReactNode): string | undefined => {
  if (!isValidElement<{ children?: ReactNode }>(node)) return typeof node === "string" ? node : undefined;
  const { children } = (node as ReactElement<{ children?: ReactNode }>).props;
  return Array.isArray(children) ? children.map(text).join("") : text(children);
};

it("shows what the last action did, and lets loading and errors take its place", () => {
  expect(ActionStatus({ action: status({}) })).toBeNull();
  expect(text(ActionStatus({ action: status({ done: "3 other sessions were ended." }) }))).toBe("3 other sessions were ended.");
  expect(text(ActionStatus({ action: status({ done: "3 other sessions were ended.", busy: true }) }))).toBe(tIn("en", "common.loading"));
  expect(text(ActionStatus({ action: status({ done: "3 other sessions were ended.", error: "failed" }) }))).toBe(tIn("en", "mobileSecurity.failed"));
});
