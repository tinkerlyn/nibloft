import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { fallbackPageType } from "../../src/plugins/fallback/page";
import { PluginPage } from "../../src/plugins/fallback/PluginPage";
import { BrowserHandoff } from "../../src/plugins/fallback/BrowserHandoff";
import { pluginPageBrowserUrl } from "../../src/plugins/fallback/browser";
import { tIn } from "../../src/reuse/i18n";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn(async () => undefined) },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: { identity: { issuer: "https://nibloft.example/study" } } }),
  useAccountPresentation: () => ({ scheme: "light", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));

function contents(element: ReactNode): string {
  if (typeof element === "string") return element;
  if (!isValidElement<{ children?: ReactNode }>(element)) return "";
  return Children.toArray(element.props.children).map(contents).filter(Boolean).join(" ");
}

it("opens a future plugin page with its type and web guidance", () => {
  const type = fallbackPageType({ kind: "page", pageType: "partner_calendar" });
  expect(type).toBe("partner_calendar");
  expect(contents(PluginPage({ type: type!, pageId: "page_1" }))).toBe("partner_calendar This page can be opened on the web.");
  expect(contents(PluginPage({ type: "calendar\u202ename", pageId: "page_1" }))).toBe("Unknown page type This page can be opened on the web.");
});

it("opens only the account's browser route and refuses an unsafe or missing target", async () => {
  const { Linking } = await import("react-native");
  const link = BrowserHandoff({ pageId: "page_1" });
  expect(link?.props.accessibilityRole).toBe("link");
  link?.props.onPress();
  expect(Linking.openURL).toHaveBeenCalledWith("https://nibloft.example/study/page/page_1");
  expect(BrowserHandoff({ pageId: "../admin" })).toBeNull();
  expect(pluginPageBrowserUrl("https://other.invalid?key=secret", "page_1")).toBeUndefined();
  expect(pluginPageBrowserUrl(undefined, "page_1")).toBeUndefined();
});
