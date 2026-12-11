import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { SecuritySheet } from "../../src/security/SecurityUI";

const dimensions = vi.hoisted(() => ({ width: 375, fontScale: 1 }));

vi.mock("react-native", () => ({
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  ScrollView: "ScrollView",
  View: "View",
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
  useWindowDimensions: () => dimensions,
}));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsButton: "SettingsButton", SettingsText: "SettingsText" }));

function headerDirection(node: ReactNode): string | undefined {
  if (!isValidElement<{ children?: ReactNode; style?: { flexDirection?: string }[] }>(node)) return;
  if (node.type === "View") return Object.assign({}, ...(node.props.style ?? [])).flexDirection;
  return Children.toArray(node.props.children).map(headerDirection).find(Boolean);
}

it.each([[1, "row"], [3.1, "column"]] as const)("lays out the title and Done button in a %s scale as a %s", (fontScale, direction) => {
  dimensions.fontScale = fontScale;
  const sheet = SecuritySheet({ title: "Space settings", children: null, close: vi.fn(), dismiss: vi.fn(), swipe: true });
  expect(headerDirection(sheet)).toBe(direction);
});
