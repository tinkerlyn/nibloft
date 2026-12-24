import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, XmlElement } from "yjs";
import { LocalDocument } from "../../src/document/LocalDocument";
import { draftParagraphs, draftText, editDraft } from "../../src/document/draftText";
import { DOCUMENT_FIELD } from "../../src/reuse/document";
import { LOCALES, tIn } from "../../src/reuse/i18n";
import { page } from "../downloads/fixtures";
import { author, device } from "./edit/access-fixture";

type Input = { value: string; editable: boolean; onChangeText(value: string): void };
const h = vi.hoisted(() => ({
  identity: {},
  input: undefined as Input | undefined,
  unmounted: 0,
  buttons: new Map<string, () => void>(),
  labels: new Set<string>(),
  t: undefined as ((key: string) => string) | undefined,
  alert: vi.fn(),
  copy: vi.fn(async (_text: string) => {}),
  store: {
    authored: vi.fn(async () => true), read: vi.fn(),
    retain: vi.fn(), subscribe: vi.fn(), save: vi.fn(), retry: vi.fn(), discard: vi.fn(),
  },
}));
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Alert: { alert: h.alert },
  View: ({ children }: { children: ReactNode }) => children,
  Text: ({ children }: { children: string }) => {
    useLayoutEffect(() => {
      h.labels.add(children);
      return () => { h.labels.delete(children); };
    }, [children]);
    return null;
  },
  TextInput: (props: Input) => {
    useLayoutEffect(() => { h.input = props; });
    useLayoutEffect(() => () => { h.input = undefined; h.unmounted++; }, []);
    return null;
  },
  Pressable: ({ children, onPress }: { children: { props: { children: string } }; onPress: () => void }) => {
    useLayoutEffect(() => {
      const label = children.props.children;
      h.buttons.set(label, onPress);
      return () => { h.buttons.delete(label); };
    }, [children, onPress]);
    return null;
  },
}));
vi.mock("../../modules/shell", () => ({ copyShellText: h.copy }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: { identity: h.identity } }),
  useAccountPresentation: () => ({ scheme: "light", t: h.t ?? ((key: string) => key) }),
}));
vi.mock("../../src/sync/native", () => ({
  openDocumentDrafts: async () => h.store, flushDocumentDrafts: () => undefined, wakeAccountSync: vi.fn(),
}));

const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
let change: () => void;
const show = (pageId = "page") => <LocalDocument pageId={pageId}>{null}</LocalDocument>;
beforeEach(() => {
  vi.clearAllMocks();
  h.unmounted = 0;
  h.t = undefined;
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({ nodeType: 1, tagName: "DIV", nodeName: "DIV", ownerDocument: document,
    namespaceURI: "http://www.w3.org/1999/xhtml", addEventListener() {}, textContent: "" });
  h.store.subscribe.mockImplementation((_id, listener) => { change = listener; return () => undefined; });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps the input mounted through acknowledgement and shows the reader note on reopen", async () => {
  const base = Uint8Array.of(1);
  let value: { text: string; base: Uint8Array } | undefined = { text: "", base };
  h.store.read.mockImplementation(async () => value);
  h.store.retain.mockReturnValue(async () => { value = undefined; });
  h.store.save.mockImplementation(async (_id, text) => { value = { text, base }; return base; });
  await act(async () => root.render(show()));
  expect(h.input?.editable).toBe(true);
  await act(async () => h.input?.onChangeText("Before acknowledgement"));
  await act(async () => change());
  expect(h.input?.editable).toBe(true);
  expect(h.unmounted).toBe(0);
  await act(async () => h.input?.onChangeText("Before acknowledgement, and after"));
  expect(h.store.save).toHaveBeenLastCalledWith("page", "Before acknowledgement, and after", base);
  await act(async () => root.render(null));
  expect(h.unmounted).toBe(1);
  await act(async () => root.render(show()));
  expect(h.input).toBeUndefined();
  expect(h.labels.has("documentReader.continueOnWeb")).toBe(true);
  expect(h.store.subscribe).toHaveBeenCalledTimes(1);
});

it("keeps coalesced input when a newer read arrives in the middle of a save", async () => {
  const original = Uint8Array.of(1);
  const local = Uint8Array.of(2);
  h.store.read.mockResolvedValue({ text: "One", base: original });
  h.store.retain.mockReturnValue(async () => undefined);
  const first = Promise.withResolvers<Uint8Array>();
  h.store.save.mockReturnValueOnce(first.promise).mockImplementationOnce(async () => {
    h.store.read.mockResolvedValue({ text: "Web One plus typing", base: local });
    return local;
  });
  await act(async () => root.render(show()));
  await act(async () => h.input?.onChangeText("One plus"));
  h.store.read.mockResolvedValue({ text: "Web One", base: Uint8Array.of(3) });
  await act(async () => change());
  await act(async () => h.input?.onChangeText("One plus typing"));
  await act(async () => first.resolve(local));
  expect(h.store.save).toHaveBeenNthCalledWith(2, "page", "One plus typing", local);
  expect(h.input?.value).toBe("Web One plus typing");
  expect(h.unmounted).toBe(0);
});

it("copies a refused draft and only discards it after confirmation", async () => {
  h.store.read.mockResolvedValue({ text: "Unsent", issue: "gone" });
  h.store.retain.mockReturnValue(async () => undefined);
  h.store.discard.mockResolvedValue(undefined);
  await act(async () => root.render(show()));
  expect(h.labels.has("documentReader.draft.gone")).toBe(true);
  expect(h.buttons.has("mobileDiscussion.retry")).toBe(true);
  await act(async () => h.buttons.get("documentReader.copyDraft")?.());
  expect(h.copy).toHaveBeenCalledWith("Unsent");
  await act(async () => h.buttons.get("documentReader.discardDraft")?.());
  expect(h.store.discard).not.toHaveBeenCalled();
  await act(async () => h.alert.mock.lastCall?.[2].find(({ style }: { style: string }) => style === "destructive").onPress());
  expect(h.store.discard).toHaveBeenCalledWith("page");
  expect(h.input).toBeUndefined();
  expect(h.labels.has("documentReader.continueOnWeb")).toBe(true);
});

it("offers the typing of a held row read-only, with Retry, Copy and Discard, and Discard only once confirmed", async () => {
  h.store.read.mockResolvedValue({ text: "Typed in the row", issue: "forbidden" });
  h.store.retain.mockReturnValue(async () => undefined);
  h.store.retry.mockResolvedValue(undefined);
  h.store.discard.mockResolvedValue(undefined);
  await act(async () => root.render(show()));
  expect(h.input).toMatchObject({ value: "Typed in the row", editable: false });
  expect(h.labels.has("documentReader.draft.forbidden")).toBe(true);
  expect([...h.buttons.keys()]).toEqual(["mobileDiscussion.retry", "documentReader.copyDraft", "documentReader.discardDraft"]);
  await act(async () => h.buttons.get("mobileDiscussion.retry")?.());
  expect(h.store.retry).toHaveBeenCalledWith("page");
  await act(async () => h.buttons.get("documentReader.copyDraft")?.());
  expect(h.copy).toHaveBeenCalledWith("Typed in the row");
  await act(async () => h.buttons.get("documentReader.discardDraft")?.());
  expect(h.store.discard).not.toHaveBeenCalled();
  await act(async () => h.alert.mock.lastCall?.[2].find(({ style }: { style: string }) => style === "destructive").onPress());
  expect(h.store.discard).toHaveBeenCalledWith("page");
  expect(h.input).toBeUndefined();
});

it.each(LOCALES)("says before Discard that the person's other edits, and text the server lost, go with the typing, only when they do (%s)", async (locale) => {
  h.t = (key) => tIn(locale, key as Parameters<typeof tIn>[1]);
  const edits = tIn(locale, "mobileDocumentEditor.confirmDiscard");
  h.store.retain.mockReturnValue(async () => undefined);
  for (const [index, [read, said]] of (
    [
      [{}, tIn(locale, "documentReader.confirmDiscard")],
      [{ edits: true }, edits],
      [{ edits: true, server: true }, `${edits} ${tIn(locale, "mobileDocumentEditor.confirmDiscardServer")}`],
    ] as const
  ).entries()) {
    h.store.read.mockResolvedValue({ text: "Typed in the row", issue: "forbidden", ...read });
    await act(async () => root.render(show(`page-${index}`)));
    await act(async () => h.buttons.get(tIn(locale, "documentReader.discardDraft"))?.());
    expect(h.alert.mock.lastCall?.[1]).toBe(said);
  }
});

it.each(LOCALES)("names text the server lost without showing it: no field, Copy or Retry, and Discard only once confirmed (%s)", async (locale) => {
  h.t = (key) => tIn(locale, key as Parameters<typeof tIn>[1]);
  h.store.read.mockResolvedValue({ text: "", issue: "gone", edits: true, server: true });
  h.store.retain.mockReturnValue(async () => undefined);
  h.store.discard.mockResolvedValue(undefined);
  await act(async () => root.render(show()));
  // One text is one VoiceOver element: why the page is not here, then what the iPad still has of it.
  const sentence = tIn(locale, "documentReader.serverLostText");
  if (locale !== "en") expect(sentence).not.toBe(tIn("en", "documentReader.serverLostText"));
  expect([...h.labels].filter((label) => !h.buttons.has(label))).toEqual([`${h.t("documentReader.draft.gone")} ${sentence}`]);
  expect(h.input).toBeUndefined();
  expect([...h.buttons.keys()]).toEqual([h.t("documentReader.discardDraft")]);
  await act(async () => h.buttons.get(h.t!("documentReader.discardDraft"))?.());
  // Changes of the person's that typed nothing go too, and nothing above says that they are there.
  expect(h.alert.mock.lastCall?.[1]).toBe(`${h.t("mobileDocumentEditor.confirmDiscard")} ${h.t("mobileDocumentEditor.confirmDiscardServer")}`);
  expect(h.store.discard).not.toHaveBeenCalled();
  const [cancel, confirm] = h.alert.mock.lastCall![2] as { style: string; onPress?: () => void }[];
  expect([cancel!.style, cancel!.onPress, confirm!.style]).toEqual(["cancel", undefined, "destructive"]);
  await act(async () => confirm!.onPress!());
  expect(h.store.discard).toHaveBeenCalledWith("page");
  expect([...h.buttons.keys()]).toEqual([]);
  expect([...h.labels].some((label) => label.includes(sentence))).toBe(false);
});

it("asks about the person's own unsent image, which Discard deletes with the text the server lost", async () => {
  h.t = (key) => tIn("en", key as Parameters<typeof tIn>[1]);
  const d = await device([page("p")]);
  d.server.web("p", author().append("alpha"));
  await d.download(d.server.snapshot("p").update);
  const ipad = new Doc();
  applyUpdate(ipad, d.server.snapshot("p").update);
  const before = encodeStateVector(ipad);
  const image = new XmlElement("image");
  image.setAttribute("src", "/api/files/mine.png");
  ipad.getXmlFragment(DOCUMENT_FIELD).push([image]);
  await d.type(encodeStateAsUpdate(ipad, before), "");
  const browser = author();
  browser.receive(d.server.snapshot("p").update);
  await d.drafts.journal.queue({ pageId: "p", session: d.session(), generation: d.generation(), update: browser.append("The server lost this"), typed: "", server: true });
  await d.drafts.journal.settled();
  await d.publish([], { trash: ["p"] });
  expect(await d.rows()).toHaveLength(2);

  h.store.read.mockImplementation((id: string) => d.drafts.read(id));
  h.store.retain.mockReturnValue(async () => undefined);
  h.store.discard.mockImplementationOnce((id: string) => d.drafts.discard(id));
  await act(async () => root.render(show("p")));
  await vi.waitFor(() => act(async () => expect([...h.buttons.keys()]).toEqual(["Discard draft"])));
  await act(async () => h.buttons.get("Discard draft")!());
  const [, question, choices] = h.alert.mock.lastCall as [string, string, { onPress?: () => void }[]];
  // "The edits to this page" covers the image, as "the text that hasn't synced" did not; nothing else on the page names it.
  expect(question).toBe(
    "Discard the edits to this page that haven’t been sent from this iPad? They can’t be brought back. This also removes any text the server lost that only this iPad may still have. Offline, the page can’t be read until it has been downloaded again.",
  );
  expect(await d.rows()).toHaveLength(2);
  await act(async () => choices[1]!.onPress!());
  await vi.waitFor(async () => expect(await d.rows()).toEqual([]));
});

it("says nothing of text the server lost beside a refused draft that has none", async () => {
  h.store.read.mockResolvedValue({ text: "", issue: "gone" });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(show()));
  expect(h.labels.has("documentReader.draft.gone")).toBe(true);
  expect(h.input).toMatchObject({ value: "", editable: false });
  expect(h.buttons.has("mobileDiscussion.retry")).toBe(true);
});

/** Words of the sentence that says typed text may be missing, and of what Discard's question then adds. */
const MISSING = {
  en: ["you typed may be missing", "anything you typed that isn’t shown"],
  de: ["getippten Textes fehlt hier möglicherweise", "getippter Text entfernt, der hier nicht angezeigt wird"],
  es: ["falte parte de lo que escribiste", "lo que escribiste y no se muestra"],
  fr: ["vous avez saisi est peut-être absente", "vous avez saisi et qui n’est pas affiché"],
  it: ["mancare una parte di ciò che hai digitato", "ciò che hai digitato e che qui non è mostrato"],
} as const;

it.each(LOCALES)("says with the message, and in Discard's question, that typed text may be missing, only when it may (%s)", async (locale) => {
  h.t = (key) => tIn(locale, key as Parameters<typeof tIn>[1]);
  const [sentence, deleted, lost] = (["documentReader.typedTextMissing", "documentReader.confirmDiscardMissing", "mobileDocumentEditor.confirmDiscardServer"] as const).map((key) =>
    tIn(locale, key),
  );
  expect(sentence).toContain(MISSING[locale][0]);
  expect(deleted).toContain(MISSING[locale][1]);
  const question = h.t("documentReader.confirmDiscard");
  h.store.retain.mockReturnValue(async () => undefined);
  const cases = [
    ...(["forbidden", "generation", "rejected", "dependencies", "rich"] as const).flatMap((issue) => [{ issue }, { issue, missing: true as const }]),
    { issue: "forbidden", missing: true, server: true } as const,
  ];
  for (const [index, read] of cases.entries()) {
    const { issue, missing = false, server = false } = read as { issue: string; missing?: boolean; server?: boolean };
    h.store.read.mockResolvedValue({ text: "about the contract", ...read });
    await act(async () => root.render(show(`page-${index}`)));
    // One text is one VoiceOver element: the reason, then the sentence.
    const reason = h.t(`documentReader.draft.${issue}`);
    expect([...h.labels].filter((label) => label.includes(reason) || label.includes(sentence!))).toEqual([missing ? `${reason} ${sentence}` : reason]);
    await act(async () => h.buttons.get(h.t!("documentReader.discardDraft"))?.());
    expect(h.alert.mock.lastCall?.[1]).toBe([question, missing && deleted, server && lost].filter(Boolean).join(" "));
  }
});

it.each([
  ["forbidden", ["mobileDiscussion.retry", "documentReader.discardDraft"]],
  // A buffer has nothing to retry: the page itself is there, and formatted.
  ["rich", ["documentReader.discardDraft"]],
])("says so when none of the typing can be shown, with Discard and nothing to copy (%s)", async (issue, buttons) => {
  h.store.read.mockResolvedValue({ text: "", issue, missing: true });
  h.store.retain.mockReturnValue(async () => undefined);
  h.store.discard.mockResolvedValue(undefined);
  await act(async () => root.render(show()));
  expect(h.labels.has(`documentReader.draft.${issue} documentReader.typedTextMissing`)).toBe(true);
  expect([...h.buttons.keys()]).toEqual(buttons);
  await act(async () => h.buttons.get("documentReader.discardDraft")?.());
  expect(h.alert.mock.lastCall?.[1]).toBe("documentReader.confirmDiscard documentReader.confirmDiscardMissing");
  await act(async () => h.alert.mock.lastCall?.[2].find(({ style }: { style: string }) => style === "destructive").onPress());
  expect(h.store.discard).toHaveBeenCalledWith("page");
});

it("says nothing is missing from a field that still holds all that was typed when its page goes out of view", async () => {
  h.store.read.mockResolvedValue({ text: "One", base: Uint8Array.of(1) });
  h.store.retain.mockReturnValue(async () => undefined);
  h.store.save.mockRejectedValue(new Error("forbidden"));
  await act(async () => root.render(show()));
  h.store.read.mockResolvedValue({ text: "", issue: "forbidden", missing: true });
  await act(async () => h.input?.onChangeText("One and more"));
  expect(h.input).toMatchObject({ value: "One and more", editable: false });
  expect(h.labels.has("documentReader.draft.forbidden")).toBe(true);
  await act(async () => h.buttons.get("documentReader.discardDraft")?.());
  expect(h.alert.mock.lastCall?.[1]).toBe("documentReader.confirmDiscard");
});

/** What the message above text whose place is gone says besides why: the other changes in those edits weren't kept. */
const LEFT_OUT = {
  en: ["characters you typed", "deleted text", "formatting", "weren’t kept"],
  de: ["getippten Zeichen", "gelöschter Text", "Formatierungen", "nicht übernommen"],
  es: ["caracteres que escribiste", "texto eliminado", "formato", "no se conservaron"],
  fr: ["caractères que vous avez saisis", "texte supprimé", "mise en forme", "n’ont pas été conservés"],
  it: ["caratteri che hai digitato", "testo eliminato", "formattazione", "non sono stati conservati"],
} as const;

it.each(LOCALES)("says in one text why recovered typing is offered and what it leaves out (%s)", async (locale) => {
  h.t = (key) => tIn(locale, key as Parameters<typeof tIn>[1]);
  h.store.read.mockResolvedValue({ text: "Typed", issue: "dependencies", recovered: true });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(show()));
  // One text is one VoiceOver element: the reason, then what is left out.
  const [message, ...more] = [...h.labels].filter((label) => label.includes(h.t!("documentReader.draft.dependencies")));
  expect(more).toEqual([]);
  expect(message!.startsWith(h.t("documentReader.draft.dependencies") + " ")).toBe(true);
  for (const words of LEFT_OUT[locale]) expect(message).toContain(words);
  if (locale !== "en") expect(message).not.toContain(tIn("en", "mobileDocumentEditor.recoveredNote"));
});

it.each([
  ["gone", false],
  ["dependencies", true],
  ["ended", true],
] as const)("shows text recovered from editor rows read-only with Copy and Discard but no Retry (%s)", async (issue, pageShown) => {
  const { Text } = await import("react-native");
  h.store.read.mockResolvedValue({ text: "Typed", issue, recovered: true });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(<LocalDocument pageId="page"><Text>The page itself</Text></LocalDocument>));
  expect(h.input).toMatchObject({ value: "Typed", editable: false });
  const note = issue === "dependencies" ? " mobileDocumentEditor.recoveredNote" : "";
  expect(h.labels.has(`documentReader.draft.${issue}${note}`)).toBe(true);
  expect(h.buttons.has("mobileDiscussion.retry")).toBe(false);
  expect(h.buttons.has("documentReader.copyDraft")).toBe(true);
  expect(h.buttons.has("documentReader.discardDraft")).toBe(true);
  // A restore that could not place the text, or access granted again, leaves the page there: it shows below the text.
  expect(h.labels.has("The page itself")).toBe(pageShown);
});

it("shows the reader's loading state, and no text or input, while the draft waits for its body; then the whole text, editable", async () => {
  const { Text } = await import("react-native");
  const base = Uint8Array.of(1);
  h.store.read.mockResolvedValue({ text: "", awaitingBody: true });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(<LocalDocument pageId="page" waiting={<Text>common.loading</Text>}><Text>common.loading</Text></LocalDocument>));
  expect(h.input).toBeUndefined();
  expect(h.labels.has("common.loading")).toBe(true);
  expect(h.buttons.size).toBe(0);
  expect(h.store.save).not.toHaveBeenCalled();
  // The reader has the body before the draft's own read sees it: still the loading state, not the body read-only.
  await act(async () =>
    root.render(<LocalDocument pageId="page" waiting={<Text>common.loading</Text>}><Text>The body, read-only</Text></LocalDocument>),
  );
  expect(h.labels.has("The body, read-only")).toBe(false);
  expect(h.labels.has("common.loading")).toBe(true);
  // The body arrives: the page's whole text, editable, in place of the loading state.
  h.store.read.mockResolvedValue({ text: "Bb\nCc km", base });
  await act(async () => change());
  expect(h.input).toMatchObject({ value: "Bb\nCc km", editable: true });
  expect(h.labels.has("common.loading")).toBe(false);
  h.store.save.mockResolvedValue(base);
  await act(async () => h.input?.onChangeText("Bb\nCc km more"));
  expect(h.store.save).toHaveBeenLastCalledWith("page", "Bb\nCc km more", base);
});

it("shows rows that cannot apply on the body as refused: what the person typed, read-only, with Copy and Discard", async () => {
  const { Text } = await import("react-native");
  h.store.read.mockResolvedValue({ text: "new km", issue: "dependencies" });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(<LocalDocument pageId="page" waiting={<Text>common.loading</Text>}><Text>The page itself</Text></LocalDocument>));
  expect(h.input).toMatchObject({ value: "new km", editable: false });
  // Refused, not recovered: the draft keeps all its changes and Retry may still place them, so nothing is said to be lost.
  expect(h.labels.has("documentReader.draft.dependencies")).toBe(true);
  expect(h.labels.has("common.loading")).toBe(false);
  await act(async () => h.buttons.get("documentReader.copyDraft")?.());
  expect(h.copy).toHaveBeenCalledWith("new km");
  expect(h.buttons.has("documentReader.discardDraft")).toBe(true);
});

it("offers no Copy for a refusal with nothing typed to copy, only Retry and Discard", async () => {
  h.store.read.mockResolvedValue({ text: "", issue: "dependencies" });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(show()));
  expect(h.labels.has("documentReader.draft.dependencies")).toBe(true);
  expect(h.buttons.has("documentReader.copyDraft")).toBe(false);
  expect(h.buttons.has("documentReader.discardDraft")).toBe(true);
  expect(h.buttons.has("mobileDiscussion.retry")).toBe(true);
});

it("turns an open, editable pane to the loading state when its body becomes unusable, after saving what is in the field", async () => {
  const { Text } = await import("react-native");
  const base = Uint8Array.of(1);
  const saved = Uint8Array.of(2);
  h.store.read.mockResolvedValue({ text: "Cc\nBb", base });
  h.store.retain.mockReturnValue(async () => undefined);
  let finish: (value: Uint8Array) => void = () => undefined;
  h.store.save.mockImplementation(() => new Promise<Uint8Array>((resolve) => (finish = resolve)));
  await act(async () => root.render(<LocalDocument pageId="page" waiting={<Text>common.loading</Text>}><Text>The body</Text></LocalDocument>));
  expect(h.input).toMatchObject({ value: "Cc\nBb", editable: true });
  // The person types; while the save is in flight, the queue marks the body unavailable and the draft's read waits.
  await act(async () => h.input?.onChangeText("Cc typed\nBb"));
  h.store.read.mockResolvedValue({ text: "", awaitingBody: true });
  await act(async () => change());
  expect(h.store.save).toHaveBeenLastCalledWith("page", "Cc typed\nBb", base);
  // The save of what was in the field completes on its whole base; then the pane shows the loading state.
  await act(async () => finish(saved));
  expect(h.input).toBeUndefined();
  expect(h.labels.has("common.loading")).toBe(true);
  expect(h.labels.has("The body")).toBe(false);
});

it("keeps typing while the clocks disagree, and offers Retry but neither Copy nor Discard", async () => {
  const doc = new Doc();
  editDraft(doc, [], "Unsent");
  const { encodeStateAsUpdate } = await import("yjs");
  h.store.read.mockResolvedValue({ text: "Unsent", issue: "clock", base: encodeStateAsUpdate(doc) });
  h.store.retain.mockReturnValue(async () => undefined);
  await act(async () => root.render(show()));
  expect(h.labels.has("documentReader.draft.clock")).toBe(true);
  expect(h.input?.editable).toBe(true);
  expect(h.buttons.has("mobileDiscussion.retry")).toBe(true);
  expect(h.buttons.has("documentReader.copyDraft")).toBe(false);
  expect(h.buttons.has("documentReader.discardDraft")).toBe(false);
  doc.destroy();
});

it.each([
  ["A\nB\nC", "New\nA\nB\nC", [1, 2, 3]],
  ["A\nB\nC", "A\nNew\nB\nC", [0, 2, 3]],
  ["A\nB\nC", "A\nB\nC\nNew", [0, 1, 2]],
  ["New\nA\nB\nC", "A\nB\nC", [-1, 0, 1, 2]],
  ["A\nNew\nB\nC", "A\nB\nC", [0, -1, 1, 2]],
  ["A\nB\nC\nNew", "A\nB\nC", [0, 1, 2, -1]],
])("preserves paragraph identity when changing %j to %j", (before, after, positions) => {
  const doc = new Doc();
  editDraft(doc, [], before);
  const original = draftParagraphs(doc)!;
  editDraft(doc, original, after);
  const next = draftParagraphs(doc)!;
  expect(original.map((block) => next.indexOf(block))).toEqual(positions);
  expect(draftText(next)).toBe(after);
  doc.destroy();
});
