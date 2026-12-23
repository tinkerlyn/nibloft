import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { act, createRef, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { AdvancedCellContext } from "../../src/database/cells/advanced/context";
import { FileFields } from "../../src/database/cells/advanced/FileFields";
import type { KeptFile } from "../../src/database/files/uploads";
import { CellEditor, DraftCellEditor, type CellEditorHandle } from "../../src/database/cells";
import { decodeCellDraft, type CellDraft, type CellDraftSlot } from "../../src/database/cells/core/drafts";
import { cellFormat } from "../../src/database/cells/core/value";
import { PropertySettings } from "../../src/database/schema/PropertySettings";
import { CellChanged } from "../../src/database/model";
import { commitDatabaseCell } from "../../src/database/writes";
import type { PageFrame } from "../../src/sync/types";
import type { CellValue, DatabaseProperty } from "../../src/reuse/database";
import { amount, device, fakeProjection, follow, formula, linkedRow, price, property, relation, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

type Input = { value: string; onChangeText: (value: string) => void; onBlur: () => void };
type AppListener = (state: "active" | "inactive" | "background") => Promise<void>;
type AlertAction = { text: string; onPress?: () => void };
const native = vi.hoisted(() => ({
  input: undefined as Input | undefined,
  buttons: new Map<string, () => void>(),
  inputs: new Map<string, Input>(),
  pickers: new Map<string, (event: { nativeEvent: { value: string } }) => void>(),
  switches: new Map<string, (value: boolean) => void>(),
  modalClose: undefined as (() => void) | undefined,
  text: new Set<string>(),
  id: "00000000-0000-4000-8000-000000000001",
  state: undefined as AppListener | undefined,
  alert: vi.fn<(_title: string, _message: string | undefined, _buttons: AlertAction[]) => void>(),
  interpolate: false,
  fileCells: { supported: false, runtime: undefined as unknown, kept: [] as unknown[] },
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Alert: { alert: native.alert },
  AppState: {
    addEventListener(_type: string, listener: AppListener) {
      native.state = listener;
      return {
        remove: () => {
          native.state = undefined;
        },
      };
    },
  },
  Modal: ({ children, onRequestClose }: { children: ReactNode; onRequestClose: () => void }) => {
    native.modalClose = onRequestClose;
    return children;
  },
  useWindowDimensions: () => ({ fontScale: 1 }),
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => children,
  Pressable: ({
    accessibilityLabel,
    disabled,
    onPress,
    children,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
    children?: { props?: { children?: string } }[];
  }) => {
    const label = accessibilityLabel ?? children?.[0]?.props?.children;
    if (label && onPress && !disabled) native.buttons.set(label, onPress);
    return null;
  },
  Switch: ({ accessibilityLabel, onValueChange }: { accessibilityLabel: string; onValueChange: (value: boolean) => void }) => {
    native.switches.set(accessibilityLabel, onValueChange);
    return null;
  },
  ScrollView: ({ children }: { children: ReactNode }) => children,
  StyleSheet: { create: (rules: unknown) => rules },
  Text: ({ children }: { children: unknown }) => {
    if (typeof children === "string") native.text.add(children);
    return null;
  },
  TextInput: (props: Input & { accessibilityLabel?: string }) => {
    native.input = props;
    if (props.accessibilityLabel) native.inputs.set(props.accessibilityLabel, props);
    return null;
  },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("expo", () => ({
  requireNativeView:
    (_module: string, view: string) =>
    ({ children, fieldLabel, onPicked }: { children?: ReactNode; fieldLabel?: string; onPicked?: (event: { nativeEvent: { value: string } }) => void }) => {
      if (view === "DatabaseDatePickerView" && fieldLabel && onPicked) native.pickers.set(fieldLabel, onPicked);
      return children ?? null;
    },
  requireNativeModule: () => ({}),
}));
vi.mock("../../src/downloads/context", () => ({
  useDownloadQueue: () => undefined,
  useDownloadView: () => ({ pages: new Map() }),
}));
vi.mock("../../src/sync/native", () => ({ nativePageId: () => "00000000-0000-4000-8000-000000000010" }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: { identity: { userId: native.id }, displayName: "Riley" } }),
  useAccountPresentation: () => ({
    scheme: "light",
    dateOrder: "mdy",
    locale: "en",
    t: (key: string, params?: object) => (native.interpolate && params ? key + JSON.stringify(params) : key),
  }),
}));
vi.mock("../../src/database/files/useFileCells", () => ({
  useFileCellsSupported: () => native.fileCells.supported,
  useFileCellRuntime: (_identity: unknown, enabled = true) => (enabled ? native.fileCells.runtime : undefined),
  useKeptFiles: () => native.fileCells.kept,
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});

// Use the monorepo's matching React and DOM renderer to exercise real hooks and cleanup.
// The native stubs render no host nodes, so only a root and event target are needed.
const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};
let container: unknown;

beforeEach(() => {
  native.alert.mockClear();
  native.interpolate = false;
  native.fileCells = { supported: false, runtime: undefined, kept: [] };
  native.input = undefined;
  native.buttons.clear();
  native.inputs.clear();
  native.pickers.clear();
  native.switches.clear();
  native.modalClose = undefined;
  native.text.clear();
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => queueMicrotask(callback));
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  };
});

afterEach(() => vi.unstubAllGlobals());

function slotAt(path: string) {
  return {
    read: () => (existsSync(path) ? decodeCellDraft(readFileSync(path, "utf8")) : undefined),
    write(draft: CellDraft | null) {
      if (draft) writeFileSync(path, JSON.stringify(draft));
      else rmSync(path, { force: true });
    },
    fingerprint: (value: CellValue) => createHash("sha256").update(JSON.stringify(value)).digest("hex"),
    background: vi.fn(async (save: () => Promise<void>) => {
      await save();
    }),
    copy: vi.fn(async () => {}),
  } satisfies CellDraftSlot;
}

async function fixture() {
  const server = fakeProjection([{ type: "schema", ...selection, properties: [amount], role: "full" }, row("row-0", null, { amount: 1 })]);
  const { model, replica, close } = await device(server.transport);
  await follow(model);
  const view = model.openView(selection);
  const root = createRoot(container);
  const editor = createRef<CellEditorHandle>();
  const temp = makeTestTempDir("nibloft-cell-editor-");
  const draftPath = join(temp, "checkpoint");
  const format = cellFormat("en", "mdy", { people: {}, related: {}, rollupTargets: {} });
  const dismissed = vi.fn();
  const write = async (value: CellValue) => {
    await model.setCells(selection, "row-0", { amount: value });
  };
  const commit = vi.fn(write);
  let mounted = false;
  return {
    editor,
    draftPath,
    slot: slotAt(draftPath),
    commit,
    write,
    dismissed,
    async render(slot: CellDraftSlot, value: CellValue = 1) {
      await act(async () => {
        root.render(
          <CellEditor
            prop={amount}
            value={value}
            format={format}
            editorRef={editor}
            draftSlot={slot}
            commit={commit}
            cancel={dismissed}
            returnKey={() => {}}
          />,
        );
      });
      mounted = true;
    },
    async type(text: string) {
      await act(async () => {
        native.input!.onChangeText(text);
      });
    },
    async remove() {
      await act(async () => {
        root.render(null);
      });
      mounted = false;
    },
    async browserEdit(value: number) {
      server.nextFrames([row("row-0", null, { amount: value })]);
      await model.refresh(selection);
    },
    value: async () => (await view.readRowWindow("row-0"))?.rows[0]?.row.values.amount,
    queue: () => replica.read("SELECT state FROM sync_outbox"),
    async close() {
      if (mounted)
        await act(async () => {
          root.render(null);
        });
      await act(async () => {
        root.unmount();
      });
      // Drain editor cleanup before closing its replica.
      if (commit.mock.results.length) await commit.mock.results.at(-1)?.value.catch(() => undefined);
      view.close();
      await close();
      await removeTestTempDir(temp);
    },
  };
}

it.each(["blur", "unmount", "inactive", "background"] as const)("saves a mounted cell draft through %s", async (trigger) => {
  const f = await fixture();
  try {
    await f.render(f.slot);
    await f.type("42");
    if (trigger === "unmount") await f.remove();
    else if (trigger === "blur")
      await act(async () => {
        native.input!.onBlur();
      });
    else {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.commit.mockImplementationOnce(async (value) => {
        await hold;
        await f.write(value);
      });
      await act(async () => {
        let finished = false;
        const transition = native.state!(trigger).then(() => {
          finished = true;
        });
        try {
          await Promise.resolve();
          expect(finished).toBe(false);
        } finally {
          release();
          await transition;
        }
      });
      expect(f.slot.background).toHaveBeenCalledOnce();
      expect(await f.queue()).toEqual([{ state: "queued" }]);
      expect(f.dismissed).toHaveBeenCalledOnce();
    }
    await vi.waitFor(async () => {
      expect(await f.value()).toBe(42);
      expect(f.slot.read()).toBeUndefined();
    });
    expect(await f.queue()).toEqual([{ state: "queued" }]);
    expect(f.commit).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("flushes newer text before releasing the background lease when a prior save is in flight", async () => {
  const f = await fixture();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.commit.mockImplementationOnce(async (value) => {
      await hold;
      await f.write(value);
    });
    await f.render(f.slot);
    await f.type("42");
    let firstSave: Promise<boolean> | undefined;
    await act(async () => {
      firstSave = f.editor.current?.submit();
    });
    await f.type("43");
    await act(async () => {
      const background = native.state!("background");
      release();
      await background;
      await firstSave;
    });
    expect(await f.value()).toBe(43);
    expect(f.commit.mock.calls).toEqual([[42], [43]]);
    expect(f.slot.read()).toBeUndefined();
  } finally {
    release();
    await f.close();
  }
});

it("checkpoints a draft while typing and offers an invalid unmounted draft again with Copy", async () => {
  const f = await fixture();
  try {
    await f.render(f.slot);
    await f.type("not a number");
    // Read through a fresh slot: the checkpoint is already durable before blur or AppState.
    const reopened = slotAt(f.draftPath);
    expect(reopened.read()?.input).toBe("not a number");
    await f.remove();
    await vi.waitFor(() =>
      expect(native.alert).toHaveBeenCalledWith(
        "cell.invalidNumber",
        "mobileDatabase.recoveredDraft",
        expect.arrayContaining([expect.objectContaining({ text: "common.copy" })]),
      ),
    );
    native.alert.mock.lastCall?.[2].find(({ text }) => text === "common.copy")?.onPress?.();
    expect(f.slot.copy).toHaveBeenCalledWith("not a number");
    await f.render(reopened);
    expect(native.input?.value).toBe("not a number");
    expect(await f.queue()).toEqual([]);
    await act(async () => {
      f.editor.current?.cancel();
    });
    expect(reopened.read()).toBeUndefined();
  } finally {
    await f.close();
  }
});

it("keeps a failed background write recoverable and leaves the editor open", async () => {
  const f = await fixture();
  try {
    f.commit.mockRejectedValueOnce(new Error("replica unavailable"));
    const release = vi.fn();
    const retainEditor = vi.fn(() => release);
    await f.render({ ...f.slot, retainEditor });
    expect(retainEditor).toHaveBeenCalledOnce();
    await f.type("42");
    await act(async () => {
      await native.state!("background");
    });
    expect(f.dismissed).not.toHaveBeenCalled();
    expect(await f.queue()).toEqual([]);
    expect(slotAt(f.draftPath).read()?.input).toBe("42");
    expect(release).not.toHaveBeenCalled();
    await act(async () => {
      f.editor.current?.cancel();
    });
    await f.remove();
    expect(release).toHaveBeenCalledOnce();
    expect(f.slot.read()).toBeUndefined();
    expect(f.commit).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("offers a conflicted draft after unmount and keeps its original comparison on reopen", async () => {
  const f = await fixture();
  try {
    await f.render(f.slot);
    await f.type("42");
    await f.browserEdit(10);
    await f.render(f.slot, 10);
    await f.remove();
    await vi.waitFor(() =>
      expect(native.alert).toHaveBeenCalledWith(
        "mobileSidebar.syncConflicted",
        "mobileDatabase.recoveredDraft",
        expect.arrayContaining([expect.objectContaining({ text: "common.copy" })]),
      ),
    );
    await f.render(slotAt(f.draftPath), 10);
    expect(native.input?.value).toBe("42");
    await act(async () => {
      expect(await f.editor.current?.submit()).toBe(false);
    });
    expect(f.commit).not.toHaveBeenCalled();
    expect(await f.value()).toBe(10);
  } finally {
    await f.close();
  }
});

it.each(["mobileDatabase.replaceValue", "mobileDiscussion.keepServer"] as const)("resolves a conflicted draft with %s", async (decision) => {
  const f = await fixture();
  try {
    await f.render(f.slot);
    await f.type("42");
    await f.browserEdit(10);
    await f.render(f.slot, 10);
    await act(async () => {
      expect(await f.editor.current?.submit()).toBe(false);
    });
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.slot.read()?.input).toBe("42");
    expect(native.alert.mock.lastCall?.[0]).toBe("mobileSidebar.syncConflicted");
    const choose = native.alert.mock.lastCall?.[2].find(({ text }) => text === decision)?.onPress;
    expect(choose).toBeTypeOf("function");
    const replace = decision === "mobileDatabase.replaceValue";
    await act(async () => {
      choose?.();
      await vi.waitFor(() => expect(f.dismissed).toHaveBeenCalled());
    });
    expect(f.slot.read()).toBeUndefined();
    expect(await f.value()).toBe(replace ? 42 : 10);
    expect(await f.queue()).toEqual(replace ? [{ state: "queued" }] : []);
  } finally {
    await f.close();
  }
});

const advancedExamples: [DatabaseProperty, CellValue, CellValue, string?][] = [
  [property("when", "date"), null, { start: "2026-03-29", end: null }],
  [property("who", "person"), null, [native.id], "mobileDatabase.addItem"],
  [property("files", "file"), [{ id: native.id, name: "field-notes.txt" }], null, "mobileDatabase.removeItem"],
  [relation, null, ["target-a"], "mobileDatabase.addItem"],
];

it.each(
  advancedExamples.flatMap(([prop, initial, expected, action]) =>
    (prop.type === "file" ? (["save", "unmount", "background"] as const) : (["blur", "unmount", "background"] as const)).map((trigger) => ({
      prop,
      initial,
      expected,
      action,
      trigger,
      type: prop.type,
    })),
  ),
)("checkpoints and commits a $type editor on $trigger", async ({ prop, initial, expected, action, trigger }) => {
  const projection = fakeProjection([
    { type: "schema", ...selection, properties: [prop], role: "full" },
    row("row-0", null, { [prop.id]: initial }),
    linkedRow,
  ]);
  const { model, close } = await device(projection.transport);
  await follow(model);
  const view = model.openView(selection);
  const root = createRoot(container);
  const temp = makeTestTempDir("nibloft-advanced-editor-");
  const path = join(temp, "checkpoint");
  const slot = slotAt(path);
  const format = cellFormat("en", "mdy", { people: {}, related: {}, rollupTargets: {} });
  const commit = vi.fn(async (value: CellValue) => {
    await model.setCells(selection, "row-0", { [prop.id]: value });
  });
  const cancel = vi.fn();
  let unmounted = false;
  try {
    await act(async () =>
      root.render(
        <AdvancedCellContext.Provider value={{ model, selection, online: false, weekStartsOn: 1 }}>
          <DraftCellEditor
            prop={prop}
            value={initial}
            rowId="row-0"
            rowTitle="Morning log"
            format={format}
            draftSlot={slot}
            commit={commit}
            cancel={cancel}
            returnKey={() => {}}
          />
        </AdvancedCellContext.Provider>,
      ),
    );
    if (action) {
      if (prop.type === "person" || prop.type === "relation") {
        const query = prop.type === "person" ? "Ril" : "Target";
        native.buttons.delete(action);
        await act(async () => native.input!.onChangeText(query));
        expect(native.input!.value).toBe(query);
        expect(slot.read()).toBeUndefined();
      }
      await vi.waitFor(() => expect(native.buttons.has(action)).toBe(true));
      await act(async () => native.buttons.get(action)!());
    } else await act(async () => native.input!.onChangeText("03/29/2026"));

    expect(existsSync(path)).toBe(true);
    if (trigger === "unmount") {
      await act(async () => root.unmount());
      unmounted = true;
    } else if (trigger === "background") {
      await act(async () => native.state!("background"));
    } else if (trigger === "save") {
      // The file picker has no text field to blur.
      await act(async () => native.buttons.get("common.save")!());
    } else {
      await act(async () => native.input!.onBlur());
    }

    await vi.waitFor(async () => expect((await view.readRow("row-0"))?.row.values[prop.id]).toEqual(expected));
    expect(commit).toHaveBeenCalledExactlyOnceWith(expected, ...(prop.type === "file" ? [undefined, initial] : []));
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
  } finally {
    if (!unmounted) await act(async () => root.unmount());
    view.close();
    await close();
    await removeTestTempDir(temp);
  }
});

it.each(["formula", "relation", "rollup"] as const)("saves typed %s settings on blur, unmount and background", async (type) => {
  for (const trigger of ["blur", "unmount", "background"] as const) {
    native.buttons.clear();
    native.inputs.clear();
    const projection = fakeProjection([
      { type: "schema", ...selection, properties: [relation], role: "full" },
      { type: "relatedSchema", databaseId: target.databaseId, properties: [price] },
      row("row-0", null, {}),
    ]);
    const database = (id: string, title: string): PageFrame => ({
      type: "page",
      id,
      title,
      kind: "database",
      role: "full",
      icon: null,
      pageType: null,
      parentId: null,
      workspaceId: "workspace",
      position: 0,
      tree: null,
      locked: false,
    });
    const temp = makeTestTempDir("nibloft-schema-editor-");
    const path = join(temp, "checkpoint");
    const account = await device(projection.transport, undefined, {
      catalog: [database(selection.databaseId, "Field journal"), database(target.databaseId, "Places")],
      propertyCommands: true,
      cellDraft: () => slotAt(path),
    });
    const { model, replica } = account;
    await follow(model);
    const view = model.openView(selection);
    const info = (await view.read())!.info;
    const root = createRoot(container);
    let unmounted = false;
    async function press(label: string) {
      await act(async () => vi.waitFor(() => expect(native.buttons.has(label)).toBe(true)));
      await act(async () => native.buttons.get(label)!());
    }
    try {
      await act(async () => root.render(<PropertySettings model={model} selection={selection} info={info} online={false} send={() => {}} />));
      await press("row.properties");
      await press("type." + type);
      await act(async () => native.inputs.get("property.name")!.onChangeText("Updated property"));
      if (type === "formula") {
        await act(async () => native.inputs.get("formula.expression")!.onChangeText("1 + 1"));
      } else if (type === "relation") {
        await press("Places");
      } else {
        await press(relation.name);
        await press(price.name);
        await press("calc.sum");
      }
      expect(existsSync(path)).toBe(true);
      if (trigger === "blur") {
        await act(async () => native.inputs.get("property.name")!.onBlur());
      } else if (trigger === "background") {
        await act(async () => native.state!("background"));
      } else {
        await act(async () => root.unmount());
        unmounted = true;
      }
      await vi.waitFor(async () =>
        expect(
          await replica.read<{ name: string; type: string }>(
            "SELECT json_extract(command, '$.payload.name') AS name, json_extract(command, '$.payload.type') AS type FROM sync_outbox",
          ),
        ).toEqual([{ name: "Updated property", type }]),
      );
      expect(existsSync(path)).toBe(false);
    } finally {
      if (!unmounted) await act(async () => root.unmount());
      view.close();
      await account.close();
      await removeTestTempDir(temp);
    }
  }
});

async function reviewCell(prop: DatabaseProperty, initial: CellValue = null) {
  const projection = fakeProjection([
    { type: "schema", ...selection, properties: [prop], role: "full" },
    row("row-0", null, { [prop.id]: initial }),
    linkedRow,
  ]);
  projection.snapshot(target.databaseId, [{ type: "schema", ...target, properties: [price], role: "full" }, row("target-a", null, {})]);
  const local = await device(projection.transport);
  await follow(local.model);
  if (prop.type === "relation") await follow(local.model, target);
  const view = local.model.openView(selection);
  const info = (await view.read())!.info;
  const root = createRoot(container);
  const ref = createRef<CellEditorHandle>();
  const temp = makeTestTempDir("nibloft-review-cell-");
  const slot = slotAt(join(temp, "checkpoint"));
  const format = cellFormat("en", "mdy", { people: {}, related: {}, rollupTargets: {} });
  const commit = vi.fn<Parameters<typeof DraftCellEditor>[0]["commit"]>(async (value, rows) => {
    await commitDatabaseCell(local.model, selection, info, true, "row-0", prop, value, initial, undefined, rows);
  });
  const cancel = vi.fn();
  const render = (key = "cell", value = initial) =>
    act(async () => {
      root.render(
        <AdvancedCellContext.Provider value={{ model: local.model, selection, online: false, weekStartsOn: 1 }}>
          <DraftCellEditor
            key={key}
            prop={prop}
            value={value}
            rowId="row-0"
            format={format}
            editorRef={ref}
            draftSlot={slot}
            commit={commit}
            cancel={cancel}
            returnKey={() => {}}
          />
        </AdvancedCellContext.Provider>,
      );
    });
  const press = async (label: string) => {
    await vi.waitFor(() => expect([...native.buttons.keys()].some((key) => key.startsWith(label))).toBe(true));
    await act(async () => [...native.buttons].find(([key]) => key.startsWith(label))![1]());
  };
  return {
    ...local,
    root,
    ref,
    view,
    slot,
    render,
    press,
    commit,
    cancel,
    async close() {
      await act(async () => root.unmount());
      view.close();
      await local.close();
      await removeTestTempDir(temp);
    },
  };
}

it("clamps each native calendar pick before editing the other endpoint", async () => {
  const f = await reviewCell(property("date", "date"));
  const pick = (label: string, value: string) => act(async () => native.pickers.get(label)!({ nativeEvent: { value } }));
  try {
    await f.render();
    await f.press("cell.date, ");
    await pick("cell.date", "2026-05-10");
    await act(async () => native.switches.get("cell.endDate")!(true));
    await f.press("cell.end, ");
    await pick("cell.end", "2026-05-05");
    await f.press("cell.start, ");
    await pick("cell.start", "2026-05-03");
    await f.press("common.save");
    await vi.waitFor(() => expect(f.commit).toHaveBeenCalledExactlyOnceWith({ start: "2026-05-03", end: "2026-05-10" }));
  } finally {
    await f.close();
  }
});

it("keeps the editor open after a blur commit and rebases before the next change", async () => {
  const f = await reviewCell(property("date", "date"));
  try {
    await f.render();
    await act(async () => native.inputs.get("cell.date")!.onChangeText("2026-05-10"));
    await act(async () => native.inputs.get("cell.date")!.onBlur());
    await vi.waitFor(() => expect(f.slot.read()).toBeUndefined());
    expect(f.cancel).not.toHaveBeenCalled();
    await act(async () => native.inputs.get("cell.date")!.onChangeText("2026-05-11"));
    await f.press("common.save");
    await vi.waitFor(() => expect(f.commit.mock.calls).toEqual([[{ start: "2026-05-10", end: null }], [{ start: "2026-05-11", end: null }]]));
  } finally {
    await f.close();
  }
});

it("reopens a protected legacy date and preserves it when the sheet is swiped away", async () => {
  const f = await reviewCell(property("date", "date"));
  try {
    const original = { base: f.slot.fingerprint(null), input: "2026-05-10" };
    f.slot.write(original);
    await f.render();
    expect(native.inputs.get("cell.date")?.value).toBe("05/10/2026");
    await act(async () => native.modalClose!());
    expect(f.cancel).toHaveBeenCalledOnce();
    await act(async () => f.root.render(null));
    expect(f.slot.read()).toEqual(original);
    expect(f.commit).not.toHaveBeenCalled();
    await f.render("reopened");
    await f.press("common.save");
    await vi.waitFor(() => expect(f.commit).toHaveBeenCalledExactlyOnceWith({ start: "2026-05-10", end: null }));
  } finally {
    await f.close();
  }
});

it("shows an invalid legacy date with Copy and retains the original until explicit Save", async () => {
  const f = await reviewCell(property("date", "date"));
  try {
    const original = { base: f.slot.fingerprint(null), input: "2026-05-10T18:35:01Z" };
    f.slot.write(original);
    await f.render();
    expect(native.text.has(original.input)).toBe(true);
    await f.press("common.copy");
    expect(f.slot.copy).toHaveBeenCalledExactlyOnceWith(original.input);
    await act(async () => native.inputs.get("cell.date")!.onChangeText("2026-05-11"));
    await act(async () => native.inputs.get("cell.date")!.onBlur());
    expect(f.slot.read()).toEqual(original);
    expect(f.commit).not.toHaveBeenCalled();
    await f.press("common.save");
    await vi.waitFor(() => expect(f.slot.read()).toBeUndefined());
    expect(f.commit).toHaveBeenCalledExactlyOnceWith({ start: "2026-05-11", end: null });
  } finally {
    await f.close();
  }
});

it("rechecks added relation rows in the editor before calling the writer", async () => {
  const f = await reviewCell(relation);
  try {
    await f.render();
    await f.press("mobileDatabase.addItem");
    vi.spyOn(f.model, "readRelationChoices").mockResolvedValue(undefined);
    await act(async () => expect(await f.ref.current!.submit()).toBe(false));
    expect(f.commit).not.toHaveBeenCalled();
  } finally {
    await act(async () => f.ref.current?.cancel());
    await f.close();
  }
});

it("stages New row without touching the outbox, discards it on Cancel, and saves row and link together", async () => {
  const f = await reviewCell(relation);
  const entries = () => f.replica.read<{ id: string; command: string }>("SELECT id, command FROM sync_outbox ORDER BY sequence");
  const staged = async () => {
    await act(async () => native.input!.onChangeText("New observation"));
    await f.press("table.newRow");
    expect(await entries()).toEqual([]);
  };
  try {
    await f.render();
    await staged();
    await act(async () => native.input!.onBlur());
    expect(await entries()).toEqual([]);
    await f.press("common.cancel");
    expect(f.slot.read()).toBeUndefined();
    await f.render("try-again");
    await staged();
    await f.press("common.save");
    await vi.waitFor(async () => expect(await entries()).toHaveLength(2));
    const [create, link] = await entries();
    const id = "00000000-0000-4000-8000-000000000010";
    expect(JSON.parse(create!.command)).toMatchObject({ type: "row.create", payload: { id, title: "New observation" } });
    expect(JSON.parse(link!.command)).toMatchObject({ type: "row.setCells", dependsOn: [create!.id], payload: { values: { [relation.id]: [id] } } });
  } finally {
    await f.close();
  }
});

it("rolls back related row creation if the link fails its final access check", async () => {
  const f = await reviewCell(relation);
  try {
    await f.render();
    await act(async () => native.input!.onChangeText("New observation"));
    await f.press("table.newRow");
    const queue = f.sync.enqueueRelatedRows.bind(f.sync);
    vi.spyOn(f.sync, "enqueueRelatedRows").mockImplementationOnce((link, effect, rows) =>
      queue(
        {
          ...link,
          *guard(tx) {
            yield* link.guard(tx);
            throw new Error("The row is locked.");
          },
        },
        effect,
        rows,
      ),
    );
    await act(async () => expect(await f.ref.current!.submit()).toBe(false));
    expect(await f.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
    expect(f.slot.read()?.input).toContain("New observation");
  } finally {
    await f.close();
  }
});

it("hides the property form on a linked placement", async () => {
  const f = await reviewCell(formula);
  try {
    vi.spyOn(f.model, "supportsPropertyCommands").mockReturnValue(true);
    const info = (await f.view.read())!.info;
    const linked = { ...selection, owner: { pageId: "owner", blockId: "database-block" } };
    await act(async () => f.root.render(<PropertySettings model={f.model} selection={linked} info={info} online={false} send={() => {}} />));
    expect(native.buttons.has("row.properties")).toBe(false);
  } finally {
    await f.close();
  }
});

it("offers Replace in the property form for a conflict with a live update only", async () => {
  const f = await reviewCell(formula);
  try {
    vi.spyOn(f.model, "supportsPropertyCommands").mockReturnValue(true);
    vi.spyOn(f.model, "schemaChoices").mockResolvedValue({ databases: [], relations: [] });
    const info = (await f.view.read())!.info;
    const render = (properties: DatabaseProperty[]) =>
      act(async () =>
        f.root.render(
          <PropertySettings model={f.model} selection={selection} info={{ ...info, schema: { ...info.schema, properties } }} online={false} send={() => {}} />,
        ),
      );
    await render([formula]);
    await f.press("row.properties");
    await f.press(formula.name);
    await act(async () => native.inputs.get("property.name")!.onChangeText("iPad formula"));
    await render([{ ...formula, name: "Browser formula" }]);
    await f.press("common.save");
    expect(native.alert.mock.calls.at(-1)?.[2].some(({ text }) => text === "mobileDatabase.replaceValue")).toBe(true);
    native.alert.mockClear();
    await render([]);
    await f.press("common.save");
    expect(native.alert).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

describe("file cell editor", () => {
  const kept = (id: string, filename: string, extra: Partial<KeptFile> = {}): KeptFile => ({
    id,
    databaseId: selection.databaseId,
    rowId: "row-0",
    propertyId: "files",
    rowTitle: "Morning log",
    propertyName: "Files",
    filename,
    size: 12,
    mediaType: "text/plain",
    hash: "0".repeat(64),
    queued: false,
    state: "waiting",
    ...extra,
  });

  async function render(value: { id: string; name: string }[] | null, online = true) {
    const setValue = vi.fn();
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <AdvancedCellContext.Provider value={{ model: undefined as never, selection, online, weekStartsOn: 1 }}>
          <FileFields prop={{ id: "files", name: "Files" }} rowId="row-0" rowTitle="Morning log" value={value} setValue={setValue} />
        </AdvancedCellContext.Provider>,
      ),
    );
    return { setValue, unmount: () => act(async () => root.unmount()) };
  }
  const button = (prefix: string) => [...native.buttons.keys()].find((label) => label.startsWith(prefix));

  it("offers no adding on a server without resumable uploads and says where to add files", async () => {
    const { unmount } = await render(null);
    expect(native.text.has("mobileDatabase.addFilesUnavailable")).toBe(true);
    expect(native.buttons.has("mobileDatabase.addFromFiles")).toBe(false);
    await unmount();
  });

  it("adds from Files and Photos, shows kept files with their state, and removes a waiting file", async () => {
    native.interpolate = true;
    const pick = vi.fn(async () => ({ kept: 1 }));
    const remove = vi.fn(async () => "removed");
    native.fileCells = {
      supported: true,
      runtime: { pick, run: vi.fn(), uploads: { remove, localFile: vi.fn(async () => null) } },
      kept: [
        kept("waiting", "waiting.txt"),
        kept("queued", "queued.txt", { queued: true, attachmentId: "attachment-1", state: "saving" }),
        kept("up", "photo.heic", { state: "uploading", progress: 0.5 }),
      ],
    };
    const { unmount } = await render([{ id: "attachment-1", name: "queued.txt" }]);
    expect(button('mobileDatabase.openItem{"name":"waiting.txt"}')).toContain("mobileDatabase.fileWaiting");
    expect(button('mobileDatabase.openItem{"name":"queued.txt"}')).toContain("mobileDatabase.fileSaving");
    expect(button('mobileDatabase.openItem{"name":"photo.heic"}')).toContain('mobileDatabase.fileUploading{"percent":"50%"}');
    // The queued file is listed once, as the cell's own entry.
    expect([...native.buttons.keys()].filter((label) => label.includes("queued.txt"))).toHaveLength(2);

    await act(async () => native.buttons.get("mobileDatabase.addFromFiles")!());
    expect(pick).toHaveBeenCalledWith(
      "files",
      { selection, rowId: "row-0", propertyId: "files", rowTitle: "Morning log", propertyName: "Files" },
      // One attachment in the cell and two waiting files leave room for 47.
      47,
    );
    await act(async () => native.buttons.get("mobileDatabase.addFromPhotos")!());
    expect(pick).toHaveBeenLastCalledWith("photos", expect.anything(), 47);
    await act(async () => native.buttons.get('mobileDatabase.removeItem{"name":"waiting.txt"}')!());
    expect(remove).toHaveBeenCalledWith("waiting");
    await unmount();
  });

  it("explains a full cell, a file too large to keep and an offline wait", async () => {
    const pick = vi.fn(async () => ({ error: "too_large" }));
    native.fileCells = {
      supported: true,
      runtime: { pick, run: vi.fn(), uploads: { remove: vi.fn(), localFile: vi.fn() } },
      kept: [kept("waiting", "waiting.txt")],
    };
    const full = Array.from({ length: 49 }, (_, index) => ({ id: "a" + index, name: index + ".txt" }));
    const first = await render(full, false);
    expect(button("mobileDatabase.openItem")).toBeDefined();
    expect([...native.buttons.keys()].some((label) => label.includes("mobileDatabase.fileWaitingOffline"))).toBe(true);
    await act(async () => native.buttons.get("mobileDatabase.addFromFiles")!());
    expect(pick).not.toHaveBeenCalled();
    expect(native.text.has("mobileDatabase.fileLimitReached")).toBe(true);
    await first.unmount();
    const second = await render(full.slice(1));
    await act(async () => native.buttons.get("mobileDatabase.addFromFiles")!());
    expect(pick).toHaveBeenCalledWith("files", expect.anything(), 1);
    expect(native.text.has("mobileDatabase.fileTooLargeToKeep")).toBe(true);
    await second.unmount();
  });
});

describe("file cell draft", () => {
  const files = property("files", "file", "Files");
  // Attachment IDs are UUIDs; the letter names the file.
  // A valid attachment id per letter: its last hex digit is the letter's code point.
  const uuid = (letter: string) => "00000000-0000-4000-8000-0000000000" + letter.charCodeAt(0).toString(16);
  const file = (letter: string) => ({ id: uuid(letter), name: letter + ".txt" });
  const queued = (id: string): KeptFile => ({
    id: "kept-" + id,
    databaseId: selection.databaseId,
    rowId: "row-0",
    propertyId: "files",
    rowTitle: "Morning log",
    propertyName: "Files",
    filename: id + ".txt",
    size: 12,
    mediaType: "text/plain",
    hash: "0".repeat(64),
    queued: true,
    attachmentId: uuid(id),
    state: "saving",
  });

  /** An open file cell editor whose cell value and kept files change as the parent renders it again. */
  async function open(
    initial: CellValue,
    saved?: CellDraft,
    model?: { readLiveRow: (...args: unknown[]) => Promise<{ row?: { values: Record<string, CellValue> } }> },
  ) {
    native.interpolate = true;
    const removeFromCell = vi.fn(async () => true);
    const remove = vi.fn(async (_id: string) => "queued");
    native.fileCells = { supported: true, runtime: { pick: vi.fn(), run: vi.fn(), uploads: { remove, removeFromCell, localFile: vi.fn() } }, kept: [] };
    const root = createRoot(container);
    const temp = makeTestTempDir("nibloft-file-draft-");
    const slot = slotAt(join(temp, "checkpoint"));
    if (saved) slot.write(saved);
    const format = cellFormat("en", "mdy", { people: {}, related: {}, rollupTargets: {} });
    const commit = vi.fn(async (_value: CellValue, _relatedRows?: unknown, _live?: CellValue) => {});
    const cancel = vi.fn();
    const render = (value: CellValue, kept: KeptFile[] = []) => {
      native.fileCells.kept = kept;
      return act(async () =>
        root.render(
          <AdvancedCellContext.Provider value={{ model: model as never, selection, online: true, weekStartsOn: 1 }}>
            <DraftCellEditor
              prop={files}
              value={value}
              rowId="row-0"
              rowTitle="Morning log"
              format={format}
              draftSlot={slot}
              commit={commit}
              cancel={cancel}
              returnKey={() => {}}
            />
          </AdvancedCellContext.Provider>,
        ),
      );
    };
    await render(initial);
    // A kept file is listed with Open, a file of the draft with Remove.
    const shown = (name: string) =>
      [...native.buttons.keys()].some(
        (label) => label.startsWith(`mobileDatabase.openItem{"name":"${name}"}`) || label === `mobileDatabase.removeItem{"name":"${name}"}`,
      );
    return {
      render,
      slot,
      commit,
      cancel,
      remove,
      removeFromCell,
      shown,
      press: (label: string) => act(async () => native.buttons.get(label)!()),
      removeItem: (name: string) => act(async () => native.buttons.get(`mobileDatabase.removeItem{"name":"${name}"}`)!()),
      close: async () => {
        await act(async () => root.unmount());
        await removeTestTempDir(temp);
      },
    };
  }

  it("keeps a file queued while the editor is open, and saves the person's removal against the cell as it is now", async () => {
    const f = await open([file("a"), file("b")]);
    try {
      await f.removeItem("a.txt");
      // The draft keeps the value it started from, so the removal can be applied to a cell that changed meanwhile.
      expect(f.slot.read()?.base).toBe(JSON.stringify([file("a"), file("b")]));
      expect(native.buttons.has("mobileDatabase.invalidValue")).toBe(false);
      // The file added in this editor finished uploading and its cell edit was queued: it is in the cell, not in the draft.
      native.buttons.clear();
      await f.render([file("a"), file("b"), file("n")], [queued("n")]);
      expect(f.shown("n.txt")).toBe(true);
      expect(f.shown("a.txt")).toBe(false);
      await f.press("common.save");
      expect(f.commit).toHaveBeenCalledExactlyOnceWith([file("b"), file("n")], undefined, [file("a"), file("b"), file("n")]);
      expect(native.alert).not.toHaveBeenCalled();
      expect(f.cancel).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  });

  it("shows a file added in the editor once it reached the cell, also after its kept copy is released", async () => {
    const f = await open([file("a")]);
    try {
      // The upload, the cell edit and the release can all finish before the next render: no kept file is left.
      native.buttons.clear();
      await f.render([file("a"), file("n")]);
      expect(f.shown("n.txt")).toBe(true);
      expect(f.shown("a.txt")).toBe(true);
      await f.press("common.save");
      // Nothing the person changed: nothing is written.
      expect(f.commit).not.toHaveBeenCalled();
      expect(f.cancel).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  });

  it("removes a queued file added in the editor with the draft, and Done removes it from the cell", async () => {
    const f = await open([file("a"), file("b")]);
    try {
      await f.removeItem("a.txt");
      native.buttons.clear();
      await f.render([file("a"), file("b"), file("n")], [queued("n")]);
      expect(f.shown("n.txt")).toBe(true);
      // It is part of the draft now: removing it is a draft edit, which Done applies and Cancel drops.
      await f.removeItem("n.txt");
      expect(f.remove).not.toHaveBeenCalled();
      expect(f.removeFromCell).not.toHaveBeenCalled();
      native.buttons.clear();
      await f.render([file("a"), file("b"), file("n")], [queued("n")]);
      expect(f.shown("n.txt")).toBe(false);
      await f.press("common.save");
      expect(f.commit).toHaveBeenCalledExactlyOnceWith([file("b")], undefined, [file("a"), file("b"), file("n")]);
      expect(native.alert).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("removes a queued file from the cell itself when a draft saved by an earlier version cannot follow the cell", async () => {
    // Earlier drafts kept a fingerprint of their starting value, not the value: they keep the conflict check.
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([file("a"), file("b")]))
      .digest("hex");
    const f = await open([file("a"), file("b")], { base: fingerprint, input: JSON.stringify([file("b")]) });
    try {
      native.buttons.clear();
      await f.render([file("a"), file("b"), file("n")], [queued("n")]);
      expect(f.shown("n.txt")).toBe(true);
      await f.removeItem("n.txt");
      expect(f.remove).toHaveBeenCalledWith("kept-n");
      expect(f.removeFromCell).toHaveBeenCalledWith("kept-n");
    } finally {
      await f.close();
    }
  });

  it("merges again and saves when the iPad's own file reached the cell just before Done, before the editor saw it", async () => {
    // The replica already holds the file this iPad's upload queued; the editor's value prop is one render behind.
    const readLiveRow = vi.fn(async () => ({ row: { values: { files: [file("a"), file("b"), file("i")] } } }));
    const f = await open([file("a"), file("b")], undefined, { readLiveRow });
    try {
      await f.removeItem("a.txt");
      f.commit.mockImplementationOnce(async () => {
        throw new CellChanged();
      });
      await f.press("common.save");
      // The first save was merged against the stale value and refused by the live check; nothing was written.
      expect(f.commit).toHaveBeenNthCalledWith(1, [file("b")], undefined, [file("a"), file("b")]);
      expect(readLiveRow).toHaveBeenCalledWith(selection, "row-0");
      expect(f.commit).toHaveBeenNthCalledWith(2, [file("b"), file("i")], undefined, [file("a"), file("b"), file("i")]);
      expect(f.commit).toHaveBeenCalledTimes(2);
      expect(native.alert).not.toHaveBeenCalled();
      expect(f.cancel).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  });

  it("saves a draft written by an earlier version as before: unchanged cell without an alert, changed cell as a conflict", async () => {
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([file("a"), file("b")]))
      .digest("hex");
    const unchanged = await open([file("a"), file("b")], { base: fingerprint, input: JSON.stringify([file("b")]) });
    try {
      await unchanged.press("common.save");
      expect(unchanged.commit).toHaveBeenCalledExactlyOnceWith([file("b")]);
      expect(native.alert).not.toHaveBeenCalled();
      expect(unchanged.cancel).toHaveBeenCalledOnce();
    } finally {
      await unchanged.close();
    }
    const changed = await open([file("a"), file("b"), file("w")], { base: fingerprint, input: JSON.stringify([file("b")]) });
    try {
      await changed.press("common.save");
      expect(changed.commit).not.toHaveBeenCalled();
      expect(native.alert).toHaveBeenCalledWith("mobileSidebar.syncConflicted", undefined, expect.any(Array));
    } finally {
      await changed.close();
    }
  });

  it("saves again without a conflict when the cell changed while a failed save was in flight", async () => {
    const f = await open([file("a"), file("b")]);
    try {
      await f.removeItem("a.txt");
      let fail!: (error: Error) => void;
      f.commit.mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject;
          }),
      );
      const first = f.press("common.save");
      // A browser adds a file while the save is in flight; the save then fails.
      await f.render([file("a"), file("b"), file("w")]);
      fail(new Error("offline"));
      await first;
      native.alert.mockClear();
      await f.press("common.save");
      expect(f.commit).toHaveBeenLastCalledWith([file("b"), file("w")], undefined, [file("a"), file("b"), file("w")]);
      expect(native.alert).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("applies the person's removal to a browser's change that arrived while the editor was open, without a conflict", async () => {
    const f = await open([file("a"), file("b")]);
    try {
      await f.removeItem("a.txt");
      // A browser added a file and removed another meanwhile.
      await f.render([file("a"), file("w")]);
      await f.press("common.save");
      expect(f.commit).toHaveBeenCalledExactlyOnceWith([file("w")], undefined, [file("a"), file("w")]);
      expect(native.alert).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
});
