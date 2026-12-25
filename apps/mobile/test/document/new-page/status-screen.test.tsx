import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalDocument } from "../../../src/document/LocalDocument";
import type { UnsentStatus } from "../../../src/document/unsent";
import { PageStatus } from "../../../src/document/UnsentStatus";
import { LOCALES, tIn, type Locale } from "../../../src/reuse/i18n";
import { page } from "../../downloads/fixtures";
import { cleanup } from "../edit/access-fixture";
import { keystrokes, newPage } from "./fixture";

type Input = { value: string; editable: boolean; onChangeText(value: string): void; onFocus(): void; onBlur(): void };
type Label = { text: string; ramp?: string; fixed: boolean };
const h = vi.hoisted(() => ({
  identity: {},
  locale: "en" as string,
  store: undefined as unknown,
  input: undefined as Input | undefined,
  labels: new Set<Label>(),
  said: [] as string[],
}));
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AccessibilityInfo: { announceForAccessibilityWithOptions: (text: string) => void h.said.push(text) },
  StyleSheet: { create: (rules: unknown) => rules },
  View: ({ children }: { children: ReactNode }) => children ?? null,
  Text: ({ children, dynamicTypeRamp, allowFontScaling, maxFontSizeMultiplier }: {
    children: string; dynamicTypeRamp?: string; allowFontScaling?: boolean; maxFontSizeMultiplier?: number;
  }) => {
    useLayoutEffect(() => {
      const label = { text: children, ramp: dynamicTypeRamp, fixed: allowFontScaling === false || maxFontSizeMultiplier !== undefined };
      h.labels.add(label);
      return () => void h.labels.delete(label);
    });
    return null;
  },
  TextInput: (props: Input) => {
    useLayoutEffect(() => { h.input = props; });
    useLayoutEffect(() => () => { h.input = undefined; }, []);
    return null;
  },
  Pressable: () => null,
}));
vi.mock("../../../modules/shell", () => ({ copyShellText: vi.fn() }));
vi.mock("../../../src/account/preferences/AccountProvider", () => {
  let locale = "";
  let t: unknown;
  return {
    useAccountPreferences: () => ({ account: { identity: h.identity } }),
    useAccountPresentation: () => {
      if (locale !== h.locale) {
        locale = h.locale;
        t = (key: Parameters<typeof tIn>[1]) => tIn(h.locale as Locale, key);
      }
      return { scheme: "light", t };
    },
  };
});
vi.mock("../../../src/sync/native", () => ({
  openDocumentDrafts: async () => h.store, flushDocumentDrafts: () => undefined, wakeAccountSync: vi.fn(),
}));
vi.setConfig({ testTimeout: 20_000 });

const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  h.locale = "en";
  h.said = [];
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({ nodeType: 1, tagName: "DIV", nodeName: "DIV", ownerDocument: document,
    namespaceURI: "http://www.w3.org/1999/xhtml", addEventListener() {}, textContent: "" });
  // Undone in reverse: the page closes before the replica it reads, and both before what React runs on.
  cleanup.push(async () => vi.unstubAllGlobals(), async () => void vi.useRealTimers());
});
const render = async (node: ReactNode) => {
  await act(async () => root.render(node));
};
const texts = () => [...h.labels].map(({ text }) => text);

const waiting = "Not sent yet";
const offline = "Offline · Changes will send when you reconnect.";
const none = "No unsent changes left";

describe("the row above a page's text", () => {
  let show: (status: UnsentStatus | undefined, sent?: boolean) => Promise<void>;
  let watching: string[];
  const store = {
    watchUnsent: (pageId: string, listener: (status: UnsentStatus | undefined, sent: boolean) => void) => {
      watching.push(pageId);
      show = (status, sent = false) => act(async () => listener(status, sent));
      return () => void watching.splice(watching.indexOf(pageId), 1);
    },
  };
  const row = (props: Partial<Parameters<typeof PageStatus>[0]> = {}) => render(<PageStatus pageId="p" store={store} {...props} />);
  beforeEach(() => {
    watching = [];
    cleanup.push(() => act(async () => root.unmount()));
  });

  it("says it once as it appears and once as nothing is left, whatever it changes to between", async () => {
    await row();
    expect([texts(), h.said]).toEqual([[], []]);
    await show("offline");
    expect([texts(), h.said]).toEqual([[offline], [offline]]);
    await show("waiting");
    await show("offline");
    await show("waiting");
    await row();
    expect([texts(), h.said]).toEqual([[waiting], [offline]]);
    await show(undefined, true);
    expect([texts(), h.said]).toEqual([[], [offline, none]]);
    await show("waiting");
    expect(h.said).toEqual([offline, none, waiting]);
  });

  it("goes without a word when the edits are locked", async () => {
    await row();
    await show("waiting");
    await show(undefined, false);
    expect([texts(), h.said]).toEqual([[], [waiting]]);
  });

  it("says nothing beside a message that explains the edits, and does not claim that none is left", async () => {
    await row({ explained: true });
    await show("waiting");
    await show(undefined, true);
    expect([texts(), h.said]).toEqual([[], []]);
    await show("waiting");
    await row();
    expect([texts(), h.said]).toEqual([[waiting], [waiting]]);
    await row({ explained: true });
    expect(texts()).toEqual([]);
    await show(undefined, true);
    expect(h.said).toEqual([waiting]);
  });

  it("belongs to the page it shows: the next page starts without it, and nothing is said of the change", async () => {
    await row();
    await show("waiting");
    await row({ pageId: "q" });
    expect([texts(), h.said, watching]).toEqual([[], [waiting], ["q"]]);
    await render(null);
    expect(watching).toEqual([]);
  });

  it("grows with the text size, in each language", async () => {
    for (const locale of LOCALES) {
      h.locale = locale;
      await row();
      for (const status of ["waiting", "offline"] as const) {
        await show(status);
        expect([...h.labels]).toEqual([{ text: tIn(locale, `mobileDocumentEditor.unsent.${status}`), ramp: "footnote", fixed: false }]);
      }
      await show(undefined, true);
      expect(h.said.at(-1)).toBe(tIn(locale, "mobileDocumentEditor.unsent.none"));
    }
    const said = LOCALES.flatMap((locale) => (["waiting", "offline", "none"] as const).map((key) => tIn(locale, `mobileDocumentEditor.unsent.${key}`)));
    expect(new Set(said).size).toBe(said.length);
  });
});

describe("a page made on this iPad, in its plain field", () => {
  async function opened(editor = true) {
    const p = await newPage();
    h.store = p.d.drafts;
    // After the device's own, so that the page closes before its replica.
    cleanup.push(() => act(async () => root.unmount()));
    await render(<LocalDocument pageId={p.id} editor={editor}>{null}</LocalDocument>);
    await vi.waitFor(() => expect(h.input?.editable).toBe(true));
    const settle = () => act(async () => {
      // The page reads again after a save, and a read follows each change of the tables.
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
      await p.d.drafts.journal.settled();
    });
    const type = async (texts: readonly string[]) => {
      for (const text of texts) await act(async () => h.input!.onChangeText(text));
      await settle();
    };
    /** The server has all of it, and this iPad has the server's body. */
    const sent = async () => {
      await act(async () => p.d.flush());
      await act(async () => p.download());
      await settle();
    };
    return { ...p, type, settle, sent };
  }

  it("says that it is offline and then that nothing is left unsent, once each", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const p = await opened();
    act(() => p.d.drafts.setOffline(true));
    await p.type(keystrokes("Meet Anna"));
    expect([texts(), h.said]).toEqual([[], []]);
    const pass = async (ms: number) => {
      await act(async () => void await vi.advanceTimersByTimeAsync(ms));
      await p.settle();
    };
    await pass(300);
    await pass(6_000);
    expect([texts(), h.said]).toEqual([[offline], [offline]]);
    await p.type(keystrokes(" on Tuesday", "Meet Anna"));
    await pass(6_000);
    expect([texts(), h.said]).toEqual([[offline], [offline]]);
    act(() => p.d.drafts.setOffline(false));
    expect([texts(), h.said]).toEqual([[waiting], [offline]]);
    await act(async () => p.confirm());
    await pass(1_000);
    expect(texts()).toEqual([waiting]);
    await act(async () => p.d.flush());
    await pass(1_000);
    expect([texts(), h.said]).toEqual([[], [offline, none]]);
  });

  it("stays while someone is in it, and goes over to the editor once they left it and the server has all of it", async () => {
    const p = await opened();
    await act(async () => p.confirm());
    act(() => h.input!.onFocus());
    await p.type(keystrokes("First words"));
    await p.sent();
    expect([h.input?.editable, await p.retired()]).toEqual([true, 0]);
    await p.type(keystrokes(", and more", "First words"));
    act(() => h.input!.onBlur());
    await p.settle();
    // Not before the rest is there.
    expect([h.input?.editable, await p.retired()]).toEqual([true, 0]);
    await p.sent();
    expect([await p.retired(), p.d.drafts.handedOver(p.id)]).toEqual([1, true]);
    // The text stays as it is, and takes nothing more, until the editor shows it.
    expect(h.input).toMatchObject({ value: "First words, and more", editable: false });
    expect(p.d.server.text(p.id)).toBe("<paragraph>First words, and more</paragraph>");
  });

  it("keeps a key typed as it goes over, and stays the field", async () => {
    const p = await opened();
    await act(async () => p.confirm());
    await p.type(["Almost"]);
    await p.sent();
    expect(await p.retired()).toBe(1);
    // The key was on its way before the field stopped taking any.
    await p.type(["Almost!"]);
    expect([h.input?.value, h.input?.editable, await p.retired()]).toEqual(["Almost!", true, 0]);
    await p.sent();
    expect(p.d.server.text(p.id)).toBe("<paragraph>Almost!</paragraph>");
  });

  it("stays the field where no editor can take its place", async () => {
    const p = await opened(false);
    await act(async () => p.confirm());
    await p.type(["For the reader"]);
    await p.sent();
    expect([h.input?.editable, await p.retired()]).toEqual([true, 0]);
  });

  it("leaves the word to the message when access to the page ended", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const p = await opened();
    await act(async () => p.confirm());
    await p.type(["Typed before"]);
    const pass = async (ms: number) => {
      await act(async () => void await vi.advanceTimersByTimeAsync(ms));
      await p.settle();
    };
    await pass(300);
    await pass(6_000);
    expect(h.said).toEqual([waiting]);
    await act(async () => p.d.publish([page("other")]));
    await pass(6_000);
    await pass(6_000);
    expect(texts()).not.toContain(waiting);
    expect(h.said).toEqual([waiting]);
  });
});

