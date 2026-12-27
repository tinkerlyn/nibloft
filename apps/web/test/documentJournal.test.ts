import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentJournal } from "../src/editor/document-journal";

// What was typed just before a page is closed (src/editor/document-journal.ts), with a database that behaves as the
// browser's does then: writes that wait are dropped with the page. The real browsers are in the iPad's mixed harness
// (apps/mobile/test/document/mixed/closing.mixed.mjs).

/** By name: what is stored. */
let databases: Map<string, Uint8Array[]>;
/** Writes the browser has not done yet. */
let writes: (() => void)[];
let storage: Record<string, string>;
let win: EventTarget;
let docs: Y.Doc[];
const NAME = "nibloft-page-alice:one";

const request = <T>(result: T, upgrade = false) => {
  const req = { result, onupgradeneeded: (_event: unknown) => {}, onsuccess: (_event: unknown) => {} };
  queueMicrotask(() => {
    if (upgrade) req.onupgradeneeded({ target: req });
    req.onsuccess({ target: req });
  });
  return req;
};
function openDatabase(name: string) {
  const isNew = !databases.has(name);
  const updates = databases.get(name) ?? [];
  databases.set(name, updates);
  const transaction = () => {
    const tx = {
      oncomplete: () => {},
      objectStore: () => ({
        add: (value: Uint8Array) => {
          writes.push(() => (updates.push(value.slice()), tx.oncomplete()));
          return request(0);
        },
        getAll: () => request([...updates]),
        openKeyCursor: () => request(null),
        count: () => request(updates.length),
      }),
    };
    return tx;
  };
  return request({ createObjectStore() {}, transaction, close() {} }, isNew);
}

beforeEach(() => {
  [databases, writes, storage, win, docs] = [new Map(), [], {}, new EventTarget(), []];
  vi.stubGlobal("window", win);
  vi.stubGlobal("indexedDB", { open: openDatabase });
  vi.stubGlobal("IDBKeyRange", { lowerBound: () => null });
  // Its keys are its own properties, as in a browser.
  const methods = {
    getItem: (key: string) => storage[key] ?? null,
    setItem: (key: string, value: string) => void (storage[key] = value),
    removeItem: (key: string) => void delete storage[key],
  };
  vi.stubGlobal(
    "localStorage",
    new Proxy(methods, { ownKeys: () => Object.keys(storage), getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) }),
  );
});
afterEach(() => {
  for (const doc of docs) doc.destroy();
  vi.unstubAllGlobals();
});

const write = () => writes.splice(0).forEach((run) => run());
async function open(name = NAME) {
  const doc = new Y.Doc();
  docs.push(doc);
  const text = doc.getText("text");
  const journal = new DocumentJournal(name, doc);
  await journal.whenSynced;
  return { doc, text, journal, type: (words: string) => text.insert(text.length, words) };
}
/** The browser closes the page: it hears of it, and what the database hadn't done is gone. */
function closePage() {
  win.dispatchEvent(new Event("pagehide"));
  writes = [];
  win = new EventTarget();
  vi.stubGlobal("window", win);
}

it("keeps what was typed right before the page was closed, and sends it the next time", async () => {
  const page = await open();
  page.type("Kept. ");
  write();
  for (const key of "Last") page.type(key);
  closePage();

  const doc = new Y.Doc();
  const sent: unknown[] = [];
  doc.on("update", (_update, origin) => sent.push(origin));
  const journal = new DocumentJournal(NAME, doc);
  await journal.whenSynced;
  expect(doc.getText("text").toString()).toBe("Kept. Last");
  // Not as something the server sent: the provider passes everything else on to it.
  expect(sent.at(-1)).toBe(journal);

  // Closed again before it is in the database: still there. Then it is, and nothing is left over.
  closePage();
  const again = await open();
  expect(again.text.toString()).toBe("Kept. Last");
  write();
  expect(storage).toEqual({});
  expect((await open()).text.toString()).toBe("Kept. Last");
});

it("keeps it when the page is left inside the app, whose copy is closed", async () => {
  const page = await open();
  page.type("Last");
  void page.journal.destroy();
  writes = [];
  expect((await open()).text.toString()).toBe("Last");
});

it("keeps it when the page was left before its database was open", async () => {
  const doc = new Y.Doc();
  docs.push(doc);
  const journal = new DocumentJournal(NAME, doc);
  doc.getText("text").insert(0, "Early");
  void journal.destroy();
  expect((await open()).text.toString()).toBe("Early");
});

it("keeps what was typed before its database was open until the database has it", async () => {
  const doc = new Y.Doc();
  docs.push(doc);
  const journal = new DocumentJournal(NAME, doc);
  doc.getText("text").insert(0, "Early");
  await journal.whenSynced;
  await Promise.resolve();
  closePage();
  expect((await open()).text.toString()).toBe("Early");
  write();
  expect(storage).toEqual({});
  expect((await open()).text.toString()).toBe("Early");
});

it("leaves alone what another tab kept while its earlier record was being stored", async () => {
  const one = await open();
  one.type("One");
  win.dispatchEvent(new Event("visibilitychange"));
  // The first tab's own write never happens. A second tab takes over its record, and that is all the database stores.
  writes = [];
  const two = await open();
  expect(two.text.toString()).toBe("One");
  one.type("Two");
  win.dispatchEvent(new Event("pagehide"));
  write();
  expect(Object.keys(storage)).toHaveLength(1);
  expect((await open()).text.toString()).toBe("OneTwo");
});

it("leaves nothing behind once the database has it, also for a page that was only hidden", async () => {
  const page = await open();
  page.type("One");
  win.dispatchEvent(new Event("visibilitychange"));
  expect(Object.keys(storage)).toHaveLength(1);
  write();
  expect(storage).toEqual({});
  win.dispatchEvent(new Event("pagehide"));
  expect(storage).toEqual({});
});

it("keeps only what was typed here: the server has the rest", async () => {
  const page = await open();
  const other = new Y.Doc();
  other.getText("text").insert(0, "Theirs");
  Y.applyUpdate(page.doc, Y.encodeStateAsUpdate(other), "server");
  closePage();
  expect(storage).toEqual({});
});

it("keeps the page's copies in two tabs apart, and another account's from both", async () => {
  const [one, two, other] = [await open(), await open(), await open("nibloft-page-bob:one")];
  one.type("One");
  two.type("Two");
  other.type("Bob");
  closePage();
  const text = (await open()).text.toString();
  expect([text.includes("One"), text.includes("Two"), text.length]).toEqual([true, true, 6]);
  expect((await open("nibloft-page-bob:one")).text.toString()).toBe("Bob");
});

it("goes on without the browser's storage, and with a record it can't read", async () => {
  storage[`nibloft-last-keys:${NAME}:1`] = "not an update";
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const page = await open();
  expect(error).toHaveBeenCalledOnce();
  error.mockRestore();
  vi.stubGlobal("localStorage", {
    setItem() {
      throw new Error("QuotaExceededError");
    },
  });
  page.type("Typed");
  expect(() => win.dispatchEvent(new Event("pagehide"))).not.toThrow();
  write();
  expect((await open()).text.toString()).toBe("Typed");
});
