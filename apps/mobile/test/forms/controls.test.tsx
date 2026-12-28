import { createRequire } from "node:module";
import { act, isValidElement, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatabaseModel } from "../../src/database/model";
import type { DatabaseProperty } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { FormControls } from "../../src/forms/admin/FormControls";
import { formPayload, type FormEdit } from "../../src/forms/admin/draft";

type NativeProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  disabled?: boolean;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
  onValueChange?: (on: boolean) => void;
  prefersLargeDetent?: boolean;
};
const native = vi.hoisted(() => ({ elements: new Map<string, { kind: string; props: NativeProps }>() }));

function record(kind: string, renderChildren = true) {
  return function Native(props: NativeProps) {
    const id = useId();
    useLayoutEffect(() => {
      native.elements.set(id, { kind, props });
      return () => {
        native.elements.delete(id);
      };
    }, [id, props]);
    return renderChildren ? props.children : null;
  };
}

vi.mock("react-native", () => ({
  Modal: record("modal"),
  Pressable: record("pressable"),
  ScrollView: record("scroll"),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
  Switch: record("switch"),
  Text: record("text", false),
  TextInput: record("input"),
  useWindowDimensions: () => ({ width: 375, height: 720, fontScale: 3.12 }),
  View: record("view"),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: record("safe") }));
vi.mock("../../modules/shell", () => ({ NativeSheetContent: record("sheet") }));
const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t }),
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};
afterEach(() => {
  native.elements.clear();
  vi.unstubAllGlobals();
});

function accessible(kind: string, label: string) {
  const matching = [...native.elements.values()].filter(
    ({ kind: type, props }) => type === kind && (props.accessibilityLabel ?? childText(props.children)) === label,
  );
  expect(matching.length).toBeGreaterThan(0);
  return matching.map(({ props }) => props);
}
function childText(child: ReactNode) {
  if (typeof child === "string") return child;
  if (isValidElement<{ children: ReactNode }>(child) && typeof child.props.children === "string") return child.props.children;
}
const press = async (label: string, role = "button") =>
  act(async () => {
    const button = accessible("pressable", label)[0]!;
    expect(button.accessibilityRole).toBe(role);
    expect(button.disabled).toBeFalsy();
    button.onPress!();
  });
const type = async (label: string, text: string, index = 0) => act(async () => accessible("input", label)[index]!.onChangeText!(text));

function mount() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
}

it("explains the column cap in place of New form and disables buttons with unsupported settings", async () => {
  const root = mount();
  const property = { id: "future", name: "Register", type: "button", config: { button: { steps: [{ type: "future_step" }] } } };
  const legacy = { id: "legacy", name: "Legacy button", type: "button", config: { button: { label: "x".repeat(101) } } };
  const model = { readForms: async () => ({ properties: [property, legacy], canCreate: false }), subscribeColumns: () => () => {} };
  try {
    await act(async () =>
      root.render(<FormControls model={model as unknown as DatabaseModel} selection={{ databaseId: "database" }} newId={() => "new"} send={() => {}} />),
    );
    await press("Forms");
    const [button] = accessible("pressable", "Register");
    expect(button?.disabled).toBe(true);
    expect(button?.accessibilityRole).toBe("button");
    expect(accessible("pressable", "Legacy button")[0]?.disabled).toBe(true);
    expect(accessible("text", "This button has settings this version cannot edit. Edit it in the browser.")).toHaveLength(2);
    accessible("text", "This database has reached the iPad limit for columns.");
    expect(
      [...native.elements.values()].some(({ kind, props }) => kind === "pressable" && (props.accessibilityLabel ?? childText(props.children)) === "New form"),
    ).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("authors at accessibility text size in a 375-point viewport with labelled native controls", async () => {
  const root = mount();
  const property: DatabaseProperty = {
    id: "register",
    name: "Register",
    type: "button",
    position: 1,
    config: {
      button: {
        label: "Open",
        color: "red",
        steps: [],
        form: {
          title: "Registration",
          fields: [
            { id: "text", label: "Name", type: "text", required: false },
            { id: "number", label: "Selection", type: "number", required: false },
          ],
        },
      },
    },
  };
  const submit = vi.fn(async (_selection, edit: FormEdit) => {
    formPayload(edit, property);
  });
  const send = vi.fn();
  const model = { changeForm: submit, readForms: async () => ({ properties: [property], canCreate: true }), subscribeColumns: () => () => {} };
  let id = 0;
  try {
    await act(async () =>
      root.render(<FormControls model={model as unknown as DatabaseModel} selection={{ databaseId: "database" }} newId={() => String(++id)} send={send} />),
    );
    await press("Forms");
    expect(accessible("pressable", "New form")[0]?.disabled).toBeFalsy();
    expect([...native.elements.values()].find(({ kind }) => kind === "sheet")?.props.prefersLargeDetent).toBe(true);
    await press("Register · Registration");
    await press("Move up");
    await press("Field type");
    await press("Choice", "radio");
    await type("Choices", "  one, two,  ");
    const required = accessible("switch", "Required")[0]!;
    expect(required.accessibilityRole).toBe("switch");
    await act(async () => required.onValueChange!(true));
    await type("Field name", "   ");
    await press("Save");
    expect(send).not.toHaveBeenCalled();
    expect([...native.elements.values()].find(({ kind, props }) => kind === "text" && props.accessibilityRole === "alert")?.props.children).toContain(
      "config.button.form.fields.0.label",
    );
    await type("Field name", "Meal");
    await press("Save");
    expect(send).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenLastCalledWith(
      { databaseId: "database" },
      {
        kind: "update",
        id: property.id,
        expected: property,
        form: {
          title: "Registration",
          fields: [
            { id: "number", label: "Meal", type: "select", required: true, options: ["one", "two"] },
            { id: "text", label: "Name", type: "text", required: false },
          ],
        },
      },
    );
  } finally {
    await act(async () => root.unmount());
  }
});
