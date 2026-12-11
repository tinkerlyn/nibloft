import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { act, createRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { CellEditor, type CellEditorHandle } from "../../src/database/cells/core/Cell";
import { decodeCellDraft, type CellDraft, type CellDraftSlot } from "../../src/database/cells/core/drafts";
import { cellFormat } from "../../src/database/cells/core/value";
import type { CellValue } from "../../src/reuse/database";
import { amount, device, fakeProjection, follow, row, selection } from "./fixture";

type Input = { value: string; onChangeText: (value: string) => void; onBlur: () => void };
type AppListener = (state: "active" | "inactive" | "background") => Promise<void>;
type AlertAction = { text: string; onPress?: () => void };
const native = vi.hoisted(() => ({
  input: undefined as Input | undefined,
  state: undefined as AppListener | undefined,
  alert: vi.fn<(_title: string, _message: string | undefined, _buttons: AlertAction[]) => void>(),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Alert: { alert: native.alert },
  AppState: {
    addEventListener(_type: string, listener: AppListener) {
      native.state = listener;
      return { remove: () => { native.state = undefined; } };
    },
  },
  Modal: ({ children }: { children: ReactNode }) => children,
  Pressable: () => null,
  ScrollView: ({ children }: { children: ReactNode }) => children,
  StyleSheet: { create: (rules: unknown) => rules },
  Text: () => null,
  TextInput: (props: Input) => { native.input = props; return null; },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", dateOrder: "mdy", t: (key: string) => key }),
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
  native.input = undefined;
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
    read: () => existsSync(path) ? decodeCellDraft(readFileSync(path, "utf8")) : undefined,
    write(draft: CellDraft | null) {
      if (draft) writeFileSync(path, JSON.stringify(draft));
      else rmSync(path, { force: true });
    },
    fingerprint: (value: CellValue) => createHash("sha256").update(JSON.stringify(value)).digest("hex"),
    background: vi.fn(async (save: () => Promise<void>) => { await save(); }),
    copy: vi.fn(async () => {}),
  } satisfies CellDraftSlot;
}

async function fixture() {
  const server = fakeProjection([
    { type: "schema", ...selection, properties: [amount], role: "full" },
    row("row-0", null, { amount: 1 }),
  ]);
  const { model, replica, close } = await device(server.transport);
  await follow(model);
  const view = model.openView(selection);
  const root = createRoot(container);
  const editor = createRef<CellEditorHandle>();
  const temp = makeTestTempDir("nibloft-cell-editor-");
  const draftPath = join(temp, "checkpoint");
  const format = cellFormat("en", "mdy", { people: {}, related: {}, rollupTargets: {} });
  const dismissed = vi.fn();
  const write = async (value: CellValue) => { await model.setCells(selection, "row-0", { amount: value }); };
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
      await act(async () => { root.render(
        <CellEditor prop={amount} value={value} format={format} editorRef={editor} draftSlot={slot} commit={commit} cancel={dismissed} returnKey={() => {}} />,
      ); });
      mounted = true;
    },
    async type(text: string) {
      await act(async () => { native.input!.onChangeText(text); });
    },
    async remove() {
      await act(async () => { root.render(null); });
      mounted = false;
    },
    async browserEdit(value: number) {
      server.nextFrames([row("row-0", null, { amount: value })]);
      await model.refresh(selection);
    },
    value: async () => (await view.readRowWindow("row-0"))?.rows[0]?.row.values.amount,
    queue: () => replica.read("SELECT state FROM sync_outbox"),
    async close() {
      if (mounted) await act(async () => { root.render(null); });
      await act(async () => { root.unmount(); });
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
    else if (trigger === "blur") await act(async () => { native.input!.onBlur(); });
    else {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      f.commit.mockImplementationOnce(async (value) => {
        await hold;
        await f.write(value);
      });
      await act(async () => {
        let finished = false;
        const transition = native.state!(trigger).then(() => { finished = true; });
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
  const hold = new Promise<void>((resolve) => { release = resolve; });
  try {
    f.commit.mockImplementationOnce(async (value) => {
      await hold;
      await f.write(value);
    });
    await f.render(f.slot);
    await f.type("42");
    let firstSave: Promise<boolean> | undefined;
    await act(async () => { firstSave = f.editor.current?.submit(); });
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
    await vi.waitFor(() => expect(native.alert).toHaveBeenCalledWith(
      "cell.invalidNumber", "mobileDatabase.recoveredDraft", expect.arrayContaining([expect.objectContaining({ text: "common.copy" })]),
    ));
    native.alert.mock.lastCall?.[2].find(({ text }) => text === "common.copy")?.onPress?.();
    expect(f.slot.copy).toHaveBeenCalledWith("not a number");
    await f.render(reopened);
    expect(native.input?.value).toBe("not a number");
    expect(await f.queue()).toEqual([]);
    await act(async () => { f.editor.current?.cancel(); });
    expect(reopened.read()).toBeUndefined();
  } finally {
    await f.close();
  }
});

it("keeps a failed background write recoverable and leaves the editor open", async () => {
  const f = await fixture();
  try {
    f.commit.mockRejectedValueOnce(new Error("replica unavailable"));
    await f.render(f.slot);
    await f.type("42");
    await act(async () => { await native.state!("background"); });
    expect(f.dismissed).not.toHaveBeenCalled();
    expect(await f.queue()).toEqual([]);
    expect(slotAt(f.draftPath).read()?.input).toBe("42");
    await act(async () => { f.editor.current?.cancel(); });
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
    await vi.waitFor(() => expect(native.alert).toHaveBeenCalledWith(
      "mobileSidebar.syncConflicted", "mobileDatabase.recoveredDraft", expect.arrayContaining([expect.objectContaining({ text: "common.copy" })]),
    ));
    await f.render(slotAt(f.draftPath), 10);
    expect(native.input?.value).toBe("42");
    await act(async () => { expect(await f.editor.current?.submit()).toBe(false); });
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
    await act(async () => { expect(await f.editor.current?.submit()).toBe(false); });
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
