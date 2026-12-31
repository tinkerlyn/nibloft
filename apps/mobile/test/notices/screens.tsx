import { vi } from "vitest";

/** The parts of the app around the inbox and the bell, for tests of what these draw (../database/native-tree.ts). */
export const web = async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
};
export const spoken = { announce: vi.fn(), event: vi.fn() };
export async function reactNative() {
  const { native } = await import("../database/native-tree");
  const { createElement } = await web();
  const SectionList = (props: Record<string, any>) =>
    createElement(
      native("SectionList"),
      { accessibilityLabel: props.accessibilityLabel, onLayout: props.onLayout },
      props.ListHeaderComponent,
      props.sections.length ? null : props.ListEmptyComponent,
      ...props.sections.flatMap((section: { data: unknown[] }, at: number) => [
        createElement("x-part", { key: "head" + at }, props.renderSectionHeader({ section })),
        ...section.data.map((item) => createElement("x-part", { key: props.keyExtractor(item) }, props.renderItem({ item }))),
      ]),
    );
  // With its `ref`, by which VoiceOver is sent there.
  const Pressable = ({ ref, ...props }: Record<string, any>) =>
    createElement(
      "x-native",
      {
        ref: (element: { props: object } | null) => {
          if (!element) return;
          element.props = { ...props, kind: "Pressable" };
          return ref?.(element);
        },
      },
      props.children,
    );
  return {
    AccessibilityInfo: { announceForAccessibility: spoken.announce, sendAccessibilityEvent: spoken.event },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Pressable,
    SectionList,
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    View: native("View"),
  };
}
export async function presentation() {
  const { tIn } = await import("../../src/reuse/i18n");
  const value = { t: tIn.bind(null, "en"), locale: "en", dateOrder: "dmy", scheme: "light" };
  return { useAccountPresentation: () => value };
}
