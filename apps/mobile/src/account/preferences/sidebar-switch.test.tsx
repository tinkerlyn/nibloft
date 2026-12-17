import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarSwitch } from "./SidebarSwitch";

type SwitchProps = {
  value: boolean;
  disabled: boolean;
  accessibilityState: { checked: boolean };
  onValueChange: (value: boolean) => void;
};
let control: SwitchProps;
vi.mock("react-native", () => ({
  StyleSheet: { create: (rules: unknown) => rules },
  View: ({ children }: { children: ReactNode }) => children,
  Text: () => null,
  Switch: (props: SwitchProps) => {
    useLayoutEffect(() => {
      control = props;
    });
    return null;
  },
}));
vi.mock("../../../modules/controls", () => ({}));
vi.mock("../../../modules/shell", () => ({}));
vi.mock("./AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: "light" }) }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});

const requireWeb = createRequire(new URL("../../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};
afterEach(() => vi.unstubAllGlobals());

it("controls the native switch on the tap, across stale renders, rapid reversals and local failure", async () => {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  const session = { setSidebar: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise) };
  const failed = vi.fn();
  const render = (value: boolean) =>
    act(async () => root.render(<SidebarSwitch label="Library" item="library" value={value} session={session} save={(work) => void work.catch(failed)} />));
  const checked = (value: boolean) => expect(control).toMatchObject({ value, disabled: false, accessibilityState: { checked: value } });
  try {
    await render(false);
    act(() => control.onValueChange(true));
    checked(true);
    await render(false);
    checked(true);
    act(() => control.onValueChange(false));
    checked(false);
    await render(true);
    await act(async () => first.resolve());
    checked(false);
    expect(session.setSidebar.mock.calls).toEqual([
      ["library", true],
      ["library", false],
    ]);
    await act(async () => last.reject(new Error("storage full")));
    expect(failed).toHaveBeenCalledOnce();
    checked(true);
    await render(false);
    checked(false);
  } finally {
    await act(async () => root.unmount());
  }
});
