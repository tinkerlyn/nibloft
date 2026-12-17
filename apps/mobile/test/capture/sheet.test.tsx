import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { CaptureSheet } from "../../src/capture/CaptureSheet";
import type { Capture } from "../../src/capture/queue";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  StyleSheet: { create: (rules: unknown) => rules },
  Text: "Text",
  TextInput: "TextInput",
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }),
}));
vi.mock("../../src/design/Sheet", () => ({ Sheet: "Sheet" }));
vi.mock("../../src/search/states", () => ({ Banner: "Banner" }));
vi.mock("../../src/sync/native", () => ({ nativePageId: () => "new-id" }));
vi.mock("../../src/capture/CaptureDestination", () => ({
  CaptureDestinationPicker: "CaptureDestinationPicker",
  useCaptureDestination: () => destination,
}));

const state: unknown[] = [];
let next = 0;
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    const index = next++;
    if (!(index in state)) state[index] = initial;
    return [
      state[index],
      (value: unknown) => {
        state[index] = typeof value === "function" ? value(state[index]) : value;
      },
    ];
  },
}));

const destination: { online: boolean; page?: { id: string }; pending: boolean } = { online: false, pending: false };
const options = {
  identity: { issuer: "https://notes.example.test", instanceId: "instance", userId: "user" },
  tree: { spaces: [], shared: [], favorites: [], recents: [], sidebar: undefined },
  online: false,
  supported: true,
  refresh: vi.fn(),
};

type SheetProps = { primary: { enabled: boolean; label: string; onPress(): void }; children: ReactNode };
type InputProps = { accessibilityLabel?: string; value?: string; onChangeText?(value: string): void };

function mount(edit?: Capture) {
  const confirm = vi.fn().mockResolvedValue(undefined);
  const resend = vi.fn().mockResolvedValue(true);
  const close = vi.fn();
  const render = () => {
    next = 0;
    return CaptureSheet({ destination: options, supported: true, edit, queue: { confirm, edit: resend }, close }) as ReactElement<SheetProps>;
  };
  const note = (children: ReactNode) =>
    Children.toArray(children).find(
      (child): child is ReactElement<InputProps> => isValidElement<InputProps>(child) && child.props.accessibilityLabel === "mobileCapture.note",
    );
  return { render, note, confirm, resend, close };
}

beforeEach(() => {
  state.length = 0;
  destination.online = false;
  destination.page = undefined;
});

it("queues a new offline note without a destination", async () => {
  const { render, note, confirm } = mount();
  const initial = render();
  expect(initial.props.primary.enabled).toBe(false);
  note(initial.props.children)?.props.onChangeText?.("Saved before choosing a destination");
  const typed = render();
  expect(typed.props.primary.enabled).toBe(true);
  typed.props.primary.onPress();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith({ text: "Saved before choosing a destination", title: "", url: "" }, "new-id"));
});

it("keeps a refused draft ready to resend after the person chooses a destination", async () => {
  destination.online = true;
  const { render, note, resend, close } = mount({
    id: "original",
    clientId: "old-command",
    input: { text: "Saved draft", now: "2026-12-17T10:00" },
    destination: { kind: "target", pageId: null },
    state: "refused",
    reason: "Choose a capture destination.",
  });
  const held = render();
  expect(held.props.primary.enabled).toBe(false);
  expect(note(held.props.children)?.props.value).toBe("Saved draft");
  destination.page = { id: "selected" };
  const ready = render();
  expect(ready.props.primary).toMatchObject({ enabled: true, label: "mobileAuth.tryAgain" });
  ready.props.primary.onPress();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(resend).toHaveBeenCalledWith("original", { text: "Saved draft", title: "", url: "" }, "new-id");
});
