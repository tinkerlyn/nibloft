import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarTimer, TimerSheet } from "../../src/plugins/timer/core/TimerPanel";
import { emptyTimer } from "../../src/plugins/timer/core/store";
import type { useTimer } from "../../src/plugins/timer/core/TimerProvider";
import type { HeldTimerLog } from "../../src/plugins/timer/tracking/TimerReview";
import { tIn } from "../../src/reuse/i18n";

type NativeProps = {
  children?: ReactNode;
  title?: string;
  visible?: boolean;
  onDone?: () => void;
  onRequestClose?: () => void;
  onPress?: () => void;
};
type AlertButton = { text: string; style: string; onPress?: () => void };
const native = vi.hoisted(() => ({
  elements: new Map<string, { kind: string; props: NativeProps }>(),
  alert: vi.fn<(title: string, message: string, buttons: AlertButton[]) => void>(),
  copy: vi.fn(async (_value: string) => {}),
  timer: undefined as ReturnType<typeof useTimer> | undefined,
}));
function record(kind: string, renderChildren = true) {
  return function Native(props: NativeProps) {
    const id = useId();
    useLayoutEffect(() => {
      native.elements.set(id, { kind, props });
      return () => { native.elements.delete(id); };
    }, [id, props]);
    return renderChildren && props.visible !== false ? props.children : null;
  };
}
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Alert: { alert: native.alert }, Modal: record("modal"), ScrollView: record("scroll"), View: record("view"),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: record("safe") }));
vi.mock("../../modules/shell", () => ({ copyShellText: native.copy }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", locale: "en", dateOrder: "mdy", t: (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars) }),
  useAccountPreferences: () => ({}),
}));
vi.mock("../../src/design/feedback", () => ({ EmptyState: () => null, Skeleton: () => null, StatusPill: () => null, Toast: () => null }));
vi.mock("../../src/plugins/timer/tracking/TimerReview", () => ({ TimerReview: () => null }));
vi.mock("../../src/plugins/timer/tracking/TrackingPanel", () => ({ TrackingPanel: () => null }));
vi.mock("../../src/plugins/timer/tracking/controls", () => ({
  TrackerButton: record("button"), TrackerText: record("text", false), controlStyles: {},
}));
vi.mock("../../src/plugins/timer/core/native", () => ({
  TimerSheetBar: record("bar"), TimerControls: () => null, TimerSymbol: () => null,
}));
vi.mock("../../src/plugins/timer/core/TimerProvider", () => ({ useTimer: () => native.timer, useTimerClock: () => "00:00" }));

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
function draft(id: string, trashed = false): HeldTimerLog {
  const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
  return {
    reason: "timer_log_already_saved", values: {}, timerLog: { trackerName: "Project" },
    command: { type: "timer.log", id, base: {}, dependsOn: [], payload: {
      id, input: { start: "2026-03-01T10:00", end: "2026-03-01T10:02", focusMs: 120_000, comment: "Review edits worth keeping" },
    } },
    outcome: { outcome: "applied", id, target: { id, revision, fields: {
      reused: { value: true, revision }, rowId: { value: "row", revision }, databaseId: { value: "db", revision },
      ...(trashed && { trashed: { value: true, revision } }),
    } } },
  };
}
function mountRoot() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({
    nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document, addEventListener() {}, textContent: "",
  });
  return root;
}

function mount(initial = [draft("log")]) {
  const root = mountRoot();
  const openRow = vi.fn();
  let records: HeldTimerLog[] = [];
  function UI() {
    const [reviews, setReviews] = useState(initial);
    const [selectedReview, selectReview] = useState<string>();
    records = reviews;
    native.timer = {
      snapshot: emptyTimer, foreground: true, reviews, selectedReview, selectReview,
      tracking: { canRenew: () => true } as ReturnType<typeof useTimer>["tracking"],
      saveReview: async () => {},
      canCopyReview: async (id) => reviews.some(({ command }) => command.id === id),
      discardReview: async (id) => { setReviews((previous) => previous.filter(({ command }) => command.id !== id)); selectReview(undefined); },
    };
    return <TimerSheet open={false} onClose={() => {}} openSavedEntry={openRow} />;
  }
  return {
    openRow,
    get records() { return records; },
    show: () => act(async () => root.render(<UI />)),
    close: () => act(async () => root.unmount()),
  };
}
function find(kind: string, title?: string) {
  return [...native.elements.values()].find((item) => item.kind === kind && (title === undefined || item.props.title === title))?.props;
}
const press = (label: string) => act(async () => find("button", label)!.onPress!());

afterEach(() => {
  native.elements.clear();
  native.alert.mockClear();
  native.copy.mockClear();
  vi.unstubAllGlobals();
});

it.each(["Done", "system close", "Open saved entry", "cancelled dismissal", "confirmed dismissal"])("keeps the right draft state after %s", async (path) => {
  const ui = mount();
  try {
    await ui.show();
    expect(find("modal")?.visible).toBe(true);
    expect([...native.elements.values()].some(({ props }) => String(props.children).includes("Review edits worth keeping"))).toBe(true);
    await press("Copy");
    expect(native.copy).toHaveBeenCalledWith(expect.stringContaining("Review edits worth keeping"));
    if (path === "Done") await act(async () => find("bar")!.onDone!());
    else if (path === "system close") await act(async () => find("modal")!.onRequestClose!());
    else if (path === "Open saved entry") {
      await press(path);
      expect(ui.openRow).toHaveBeenCalledWith("db", "row");
    } else {
      await press("Dismiss");
      expect(ui.records).toHaveLength(1);
      const [, message, buttons] = native.alert.mock.lastCall!;
      expect(message).toBe("The reviewed values will be removed.");
      const selected = buttons.find(({ style }) => style === (path === "confirmed dismissal" ? "destructive" : "cancel"));
      expect(selected).toBeDefined();
      await act(async () => selected?.onPress?.());
    }
    expect(ui.records).toHaveLength(path === "confirmed dismissal" ? 0 : 1);
    expect(find("modal")?.visible).toBe(path === "cancelled dismissal");
    if (path !== "confirmed dismissal" && path !== "cancelled dismissal") {
      await act(async () => native.timer?.selectReview?.("log"));
      expect(find("modal")?.visible).toBe(true);
      expect(ui.records).toHaveLength(1);
    }
  } finally {
    await ui.close();
  }
});

it("keeps multiple notices hidden independently and opens them again after relaunch", async () => {
  const records = [draft("first"), draft("second")];
  const ui = mount(records);
  try {
    await ui.show();
    await act(async () => find("bar")!.onDone!());
    expect(find("modal")?.visible).toBe(true);
    await act(async () => find("bar")!.onDone!());
    expect(find("modal")?.visible).toBe(false);
    expect(ui.records).toEqual(records);
  } finally {
    await ui.close();
  }
  const reopened = mount(records);
  try {
    await reopened.show();
    expect(find("modal")?.visible).toBe(true);
  } finally {
    await reopened.close();
  }
});

it("copies the reviewed values when the saved entry is in the Trash", async () => {
  const ui = mount([draft("trashed", true)]);
  try {
    await ui.show();
    expect([...native.elements.values()].some(({ props }) => props.children === "The saved entry for this run is in the Trash.")).toBe(true);
    expect(find("button", "Open saved entry")).toBeUndefined();
    await press("Copy");
    expect(native.copy).toHaveBeenCalledWith(expect.stringContaining("Review edits worth keeping"));
    expect(ui.records).toHaveLength(1);
  } finally {
    await ui.close();
  }
});

it("sends the native sidebar the current clock and only the permitted timer commands", async () => {
  const root = mountRoot();
  const updateTimer = vi.fn(async (_value: string) => {});
  const shell = { current: { updateTimer, applySidebar: async () => {} } };
  async function show(status: "running" | "paused" | "idle", trackerId: string | null = null) {
    native.timer = {
      foreground: true,
      snapshot: { ...emptyTimer, enabled: true, state: { ...emptyTimer.state, status, trackerId } },
    };
    await act(async () => root.render(<SidebarTimer shell={shell} />));
    return JSON.parse(updateTimer.mock.lastCall![0]);
  }
  try {
    expect(await show("running")).toMatchObject({
      time: "00:00",
      paused: false,
      actions: [{ id: "timerToggle", title: tIn("en", "mobileTimer.pause") }, { id: "timerStop" }],
    });
    expect(await show("paused")).toMatchObject({
      paused: true,
      actions: [{ id: "timerToggle", title: tIn("en", "mobileTimer.resume") }, { id: "timerStop" }],
    });
    expect(await show("running", "restricted")).toMatchObject({ actions: [], hint: tIn("en", "mobileTimer.tracked") });
    expect(await show("idle")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
