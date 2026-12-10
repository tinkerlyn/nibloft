import { Children, isValidElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { DocumentProjectionPrototypeScreen } from "../src/document/DocumentProjectionPrototypeScreen";

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: vi.fn() }) }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initialize: () => unknown) => [initialize(), vi.fn()],
}));

function renderedText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (!isValidElement<{ children?: ReactNode }>(node)) return "";
  return Children.toArray(node.props.children).map(renderedText).join("");
}

test("the debug Document screen renders prose and a protected block from its sample update", () => {
  const text = renderedText(DocumentProjectionPrototypeScreen());
  expect(text).toContain("Sample field notes");
  expect(text).toContain("The first page of the notebook is ready.");
  expect(text).toContain("Protected block (futureBlock)");
});
