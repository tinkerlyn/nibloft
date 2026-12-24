import { LOCALES, tIn } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CATALOGUES } from "../../../packages/shared/src/i18n/index.js";
import manifest from "../../server/plugins/assistant/manifest.json";
// @ts-expect-error The built-in plugin is shipped as a JavaScript module.
import { activate } from "../../server/plugins/assistant/client.js";

/**
 * The Assistant's browser code with the server's AI provider. The plugin gets React from its host, and there is no
 * browser here, so it is given the few hooks it uses, over a plain tree of elements.
 */
type El = { type: unknown; props: Record<string, any>; children: Node[] };
type Node = El | string;
type Instance = { hooks: any[]; cleanups: Map<number, () => void> };

function host() {
  const instances = new Map<string, Instance>();
  let active: { instance: Instance; index: number } | null = null;
  const effects: (() => void)[] = [];
  let root: El | null = null;
  let tree: Node[] = [];
  let queued = false;
  const slot = <T>(make: () => T): { hooks: any[]; index: number } => {
    const { instance } = active!;
    const index = active!.index++;
    if (!(index in instance.hooks)) instance.hooks[index] = make();
    return { hooks: instance.hooks, index };
  };
  const React = {
    Fragment: "fragment",
    createElement: (type: unknown, props: object | null, ...children: unknown[]): El => ({
      type,
      props: { ...props },
      children: children.flat(Infinity) as Node[],
    }),
    useState<T>(initial: T | (() => T)) {
      const { hooks, index } = slot(() => (typeof initial === "function" ? (initial as () => T)() : initial));
      const set = (next: T | ((value: T) => T)) => {
        hooks[index] = typeof next === "function" ? (next as (value: T) => T)(hooks[index]) : next;
        if (!queued) queueMicrotask(render);
        queued = true;
      };
      return [hooks[index], set];
    },
    useRef<T>(current: T) {
      const { hooks, index } = slot(() => ({ current }));
      return hooks[index];
    },
    useCallback: <T>(callback: T) => callback,
    useEffect(run: () => void | (() => void), deps?: unknown[]) {
      const { hooks, index } = slot(() => null);
      const { cleanups } = active!.instance;
      if (hooks[index] && deps?.every((dep, i) => Object.is(dep, hooks[index][i]))) return;
      hooks[index] = deps ?? [];
      effects.push(() => {
        cleanups.get(index)?.();
        cleanups.set(index, run() || (() => {}));
      });
    },
  };
  function expand(node: unknown, path: string, seen: Set<string>): Node[] {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node !== "object") return [String(node)];
    const el = node as El;
    const inside = (children: unknown[], base: string) => children.flatMap((child, i) => expand(child, `${base}/${(child as El)?.props?.key ?? i}`, seen));
    if (typeof el.type !== "function") return el.type === "fragment" ? inside(el.children, path) : [{ ...el, children: inside(el.children, path) }];
    seen.add(path);
    const instance = instances.get(path) ?? { hooks: [], cleanups: new Map() };
    instances.set(path, instance);
    const outer = active;
    active = { instance, index: 0 };
    const output = el.type(el.props);
    active = outer;
    return expand(output, `${path}>`, seen);
  }
  function render() {
    queued = false;
    const seen = new Set<string>();
    tree = root ? expand(root, "", seen) : [];
    for (const [path, { cleanups }] of instances) {
      if (seen.has(path)) continue;
      instances.delete(path);
      for (const clean of cleanups.values()) clean();
    }
    for (const run of effects.splice(0)) run();
  }
  const all = (nodes = tree): El[] => nodes.flatMap((node) => (typeof node === "string" ? [] : [node, ...all(node.children)]));
  const text = (nodes = tree): string => nodes.map((node) => (typeof node === "string" ? node : text(node.children))).join(" ");
  return {
    React,
    show(element: El | null) {
      root = element;
      render();
    },
    all,
    text: () => text().replace(/\s+/g, " "),
    button: (label: string) => {
      const found = all().find((el) => el.type === "button" && text(el.children) === label);
      if (!found) throw new Error(`No button "${label}" in: ${text()}`);
      return found.props;
    },
  };
}

const rate = { id: "rate-1", input: 100, cachedInput: 10, output: 4000 };
const fast = { id: "fast", mode: "hosted", availability: "available", outputLimit: 4000, rate };
const paused = { id: "own", mode: "own-key", availability: "exhausted", outputLimit: 8000, rate: null };
const thorough = { id: "thorough", mode: "own-key", availability: "available", outputLimit: 8000, rate: null };
const line = (piece: object) => `${JSON.stringify(piece)}\n`;
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });

const metered = { available: true, metered: true, configured: true, host: "ai.example.test", limit: 20, used: 3 };
const ownService = { available: true, configured: true, provider: "Example", model: "own-model", host: "own.example.test", local: false, limit: 0, used: 0 };

let locale = "en";
let info: object = metered;
let ui: ReturnType<typeof host>;
let sent: { path: string; body: any; signal: AbortSignal }[];
let asked: { path: string; body: any }[];
let models: object[];
let reply: (request: (typeof sent)[number]) => Response | Promise<Response>;
let outcome: () => { status: string } | Promise<never>;
let selection: { note: () => string; actions: { id: string; run: (ctx: object) => void }[] };
let panel: { render: (ctx: object) => El };
const storage = new Map<string, string>();

beforeEach(() => begin());
async function begin() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  storage.clear();
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  ui = host();
  sent = [];
  asked = [];
  models = [fast, paused, thorough];
  reply = () => new Response(line({ text: "All " }) + line({ text: "of it." }) + line({ end: "complete" }));
  outcome = () => ({ status: "unresolved" });
  await activate({
    React: ui.React,
    locale,
    api: async (path: string, init?: { body: any }) => {
      asked.push({ path, body: init?.body });
      if (path === "/info") return info;
      if (path === "/models") return { models };
      if (path === "/status") return outcome();
      return { content: [] };
    },
    fetch: async (path: string, init: { body: any; signal: AbortSignal }) => {
      sent.push({ path, ...init });
      return reply(sent.at(-1)!);
    },
    registerPagePanel: (value: typeof panel) => (panel = value),
    registerSelectionMenu: (value: typeof selection) => (selection = value),
  });
}
afterEach(() => {
  locale = "en";
  info = metered;
  ui.show(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};
const statusChecks = () => asked.filter(({ path }) => path === "/status");
async function open(action: string) {
  const put = vi.fn();
  selection.actions
    .find(({ id }) => id === action)!
    .run({
      text: "Some text",
      pageId: "page-1",
      showPanel: (render: (panel: object) => El) => ui.show(render({ open: true, close: vi.fn(), insertBelow: put, replace: put, insertAfter: put })),
    });
  await settle();
  return put;
}
const submit = async () => {
  ui.all()
    .find((el) => el.type === "form")!
    .props.onSubmit({ preventDefault() {} });
  await settle();
};

it("shows the model, its rate and the limit before anything is sent", async () => {
  expect(selection.note()).toBe(
    "The selected text is sent to the AI service at ai.example.test. Before anything is sent, you see the model, its rate and the limit of the answer. 3 of 20 requests used today.",
  );
  await open("summarize");
  expect(sent).toHaveLength(0);
  expect(asked.at(-1)).toEqual({ path: "/models", body: { pageId: "page-1" } });
  expect(ui.text()).toContain(
    "100 credits for input, 10 for cached input, 4,000 for output. The owner of this page is charged. The answer has at most 4,000 tokens.",
  );
  expect(ui.text()).toContain("own (key without quota)");
  expect(
    ui
      .all()
      .filter((el) => el.type === "option")
      .map((el) => el.props.disabled),
  ).toEqual([false, true, false]);

  await submit();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    path: "/run",
    body: { action: "summarize", text: "Some text", pageId: "page-1", model: "fast", rateId: "rate-1", outputLimit: 4000 },
  });
  expect(sent[0]!.body.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(ui.text()).toContain("All of it.");
  expect(ui.text()).not.toContain("Unfinished");
  expect(statusChecks()).toHaveLength(0);

  // Another try is another charge: it is confirmed again, and gets an ID of its own.
  ui.button("Try again").onClick();
  await settle();
  expect(sent).toHaveLength(1);
  ui.all()
    .find((el) => el.type === "select")!
    .props.onChange({ target: { value: "thorough" } });
  await settle();
  expect(ui.text()).toContain("Its provider bills the owner of that key.");
  expect(ui.text()).not.toContain("owner of this page is charged");
  await submit();
  expect(sent[1]!.body).toMatchObject({ model: "thorough", rateId: null, outputLimit: 8000 });
  expect(sent[1]!.body.requestId).not.toBe(sent[0]!.body.requestId);
});

it("sends nothing without a model", async () => {
  models = [paused];
  await open("improve");
  expect(ui.text()).toContain("No model is available to you on this page.");
  expect(ui.button("Send").disabled).toBe(true);
  await submit();
  expect(sent).toHaveLength(0);
});

it("marks an incomplete answer, says why, and tells whether it was charged", async () => {
  reply = () => new Response(line({ text: "Half" }) + line({ end: "incomplete", code: "budget", status: "settled", message: "A budget has been reached." }));
  await open("summarize");
  await submit();
  for (const part of ["Half", "Unfinished answer", "A budget has been reached.", "This request was charged."]) expect(ui.text()).toContain(part);
  expect(statusChecks()).toHaveLength(0);
});

it("asks for the outcome after a lost connection under the same ID, and never sends again", async () => {
  reply = () => new Response(line({ text: "Half" }));
  await open("summarize");
  await submit();
  expect(ui.text()).toContain("The connection was lost before the answer was complete.");
  await vi.advanceTimersByTimeAsync(1500);
  await settle();
  expect(statusChecks().at(-1)!.body).toEqual({ pageId: "page-1", requestId: sent[0]!.body.requestId });
  expect(ui.text()).toContain("isn't known yet whether this request was charged");
  outcome = () => ({ status: "canceled" });
  ui.button("Check again").onClick();
  await settle();
  expect(ui.text()).toContain("Nothing was charged for this request.");
  expect(statusChecks()).toHaveLength(2);
  expect(sent).toHaveLength(1);
});

it("says that stopping may not stop the charge, and checks what became of it", async () => {
  reply = ({ signal }) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(line({ text: "Begun" })));
          signal.addEventListener("abort", () => controller.error(signal.reason));
        },
      }),
    );
  await open("summarize");
  await submit();
  expect(ui.text()).toContain("Stopping ends the text. The request may still be charged.");
  outcome = () => ({ status: "settled" });
  ui.button("Stop").onClick();
  await settle();
  expect(sent[0]!.signal.aborted).toBe(true);
  for (const part of ["Begun", "Unfinished answer", "Stopped.", "Checking whether"]) expect(ui.text()).toContain(part);
  await vi.advanceTimersByTimeAsync(1500);
  await settle();
  expect(ui.text()).toContain("This request was charged.");
  expect(sent).toHaveLength(1);
});

it("shows a refusal that was never sent without asking for an outcome", async () => {
  reply = () => Promise.reject(refusal(402, "There are no credits left for the owner of this page."));
  await open("summarize");
  await submit();
  expect(ui.text()).toContain("There are no credits left");
  expect(ui.text()).not.toContain("Unfinished");
  await vi.advanceTimersByTimeAsync(5000);
  expect(statusChecks()).toHaveLength(0);
});

it("chats with the model shown under the conversation", async () => {
  ui.show(panel.render({ pageId: "page-1", title: () => "Notes", text: () => "Page text", canEdit: true, insert: vi.fn() }));
  expect(ui.button("Summarise this page").disabled).toBe(true);
  await settle();
  expect(ui.text()).toContain("This page is sent to the AI service at ai.example.test with each question.");
  expect(ui.text()).toContain("4,000 for output");
  ui.button("Summarise this page").onClick();
  await settle();
  expect(sent[0]).toMatchObject({
    path: "/chat",
    body: { title: "Notes", text: "Page text", model: "fast", messages: [{ role: "user", content: "Summarise this page" }] },
  });
  expect(ui.text()).toContain("All of it.");

  reply = () => Promise.reject(refusal(502, "The outcome of this request is still open."));
  outcome = () => Promise.reject(refusal(404, "Not found"));
  ui.button("New conversation").onClick();
  await settle();
  ui.button("What is left to do?").onClick();
  await settle();
  await vi.advanceTimersByTimeAsync(1500);
  await settle();
  expect(ui.text()).toContain("Unfinished answer The outcome of this request is still open.");
  expect(ui.text()).toContain("The server has no record of sending this request.");
  expect(sent).toHaveLength(2);
});

it.each(["en", "fr", "de", "es", "it"])("has every text in %s", async (language) => {
  locale = language;
  await begin();
  expect(selection.note()).not.toContain("undefined");
  reply = () => new Response(line({ text: "Half" }));
  await open("summarize");
  expect(ui.text()).toMatch(/4[.,\s\u202f\u00a0]?000/);
  const seen = [ui.text()];
  await submit();
  seen.push(ui.text());
  for (const status of ["settled", "canceled", "unresolved"]) {
    outcome = () => ({ status });
    if (seen.length === 2) await vi.advanceTimersByTimeAsync(1500);
    else ui.all().find((el) => el.props.className === "ai-outcome")!;
    await settle();
    seen.push(ui.text());
  }
  for (const text of seen) expect(text).not.toMatch(/undefined|\{\w+\}/);
});

// What the welcome tour, the plugin's description and the docs say about privacy rests on these.
it.each([
  ["the server's provider", metered],
  ["its own service", ownService],
])("sends nothing until asked, then the selection, or the page with the conversation, through %s", async (name, service) => {
  info = service;
  await begin();
  if (service === ownService) reply = () => new Response("All of it.");
  /** The parts of a request that carry someone's text. */
  const texts = () => sent.map(({ body: { pageId: _, action: _a, requestId: _r, model: _m, rateId: _i, outputLimit: _o, ...rest } }) => rest);

  await open("ask");
  expect(sent).toHaveLength(0);
  ui.all()
    .find((el) => el.props.id === "ai-input")!
    .props.onChange({ target: { value: "Why?" } });
  await settle();
  await submit();
  expect(texts()).toEqual([{ text: "Some text", question: "Why?" }]);

  // Without anything to type, the click is the request with its own service. The provider's rate is confirmed first.
  sent = [];
  ui.show(null);
  await open("summarize");
  expect(sent).toHaveLength(service === ownService ? 1 : 0);
  if (service === metered) await submit();
  expect(texts()).toEqual([{ text: "Some text" }]);

  sent = [];
  ui.show(null);
  ui.show(panel.render({ pageId: `page-${name}`, title: () => "Notes", text: () => "Page text", canEdit: true, insert: vi.fn() }));
  await settle();
  expect(sent).toHaveLength(0);
  ui.button("Summarise this page").onClick();
  await settle();
  ui.all()
    .find((el) => el.type === "textarea")!
    .props.onChange({ target: { value: "And then?", style: {} } });
  await settle();
  await submit();
  const first = { role: "user", content: "Summarise this page" };
  expect(texts()).toEqual([
    { title: "Notes", text: "Page text", messages: [first] },
    { title: "Notes", text: "Page text", messages: [first, { role: "assistant", content: "All of it." }, { role: "user", content: "And then?" }] },
  ]);
});

it("tells people what is sent, in every language", () => {
  // The page's title, its text and the conversation; the selected text; and the claims that were not true.
  const words = {
    en: [/title and text with the conversation/, /selected text/, /only the text you choose|sent without a click/],
    fr: [/titre et le texte de la page avec la conversation/, /texte sélectionné/, /seulement le texte que|sans un clic/],
    de: [/Titel und den Text der Seite zusammen mit der Unterhaltung/, /markierte[rn]? Text/, /nur der Text, den|ohne Klick/],
    es: [/título y el texto de la página junto con la conversación/, /texto seleccionado/, /solo el texto que|sin un clic/],
    it: [/titolo e il testo della pagina insieme alla conversazione/, /testo selezionato/, /solo il testo che|senza un clic/],
  };
  for (const language of LOCALES) {
    const [page, selected, untrue] = words[language] as [RegExp, RegExp, RegExp];
    expect(tIn(language, "tour.assistant.tipChat")).toMatch(page);
    expect(tIn(language, "tour.assistant.tipSelection")).toMatch(selected);
    expect(manifest.description[language]).toMatch(page);
    expect(manifest.description[language]).toMatch(selected);
    for (const text of [JSON.stringify(CATALOGUES[language]), manifest.description[language]]) expect(text).not.toMatch(untrue);
  }
});
