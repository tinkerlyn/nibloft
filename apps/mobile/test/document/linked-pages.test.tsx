import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountIdentity } from "../../src/connection/types";
import type { DatabaseModel } from "../../src/database/model";
import { linkedPagesOnServer, type ServedPages } from "../../src/document/servedLinks";
import { mobileDatabaseFrameKey } from "../../src/reuse/database";
import { markReset } from "../../src/sync/catalog";
import type { PageFrame } from "../../src/sync/types";
import { testIdentity } from "../storage/storage.corpus";
import { device, fakeProjection, follow as download, property, row, selection } from "../database/fixture";

/** What the links in a text show and where they lead: this iPad's copy first, then the server's answer for this reader. */

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const { openModel, alert } = vi.hoisted(() => ({ openModel: vi.fn<() => Promise<DatabaseModel>>(), alert: vi.fn() }));
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: openModel, askLinkedPages: vi.fn() }));
const { presentation } = vi.hoisted(() => ({ presentation: { t: (key: string) => key } }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => presentation, useAccountPreferences: () => ({}) }));
vi.mock("react-native", () => ({ Alert: { alert } }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
const { LinkedPageStore, SERVED_FOR, useOpenLinked } = await import("../../src/document/linkedPages");
const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};

const identity: AccountIdentity = { issuer: testIdentity.canonicalOrigin, userId: testIdentity.accountId, instanceId: testIdentity.instanceId };
const open = { id: "open", name: "Open", color: "blue" as const, group: "todo" as const };
const schema = {
  type: "schema" as const,
  ...selection,
  role: "full" as const,
  properties: [
    property("name", "title"),
    property("ref", "unique_id", "ID", { prefix: "WEB" }),
    property("state", "status", "State", { options: [open] }),
  ],
};
const named = (id: string, title: string, number: number, after: string | null = null) => {
  const frame = row(id, after, { ref: number, state: "open" });
  return { ...frame, row: { ...frame.row, title } };
};
const login = named("login", "Fix login", 12);
const menu = named("menu", "Café menu", 13, "login");
const database = { id: selection.databaseId, title: "Tracker", kind: "database" } as PageFrame;
const pages = new Map([
  [database.id, database],
  ["plans", { id: "plans", title: "Plans", kind: "page" } as PageFrame],
]);
const cleanups: (() => unknown)[] = [];
let now = 1_000;

beforeEach(() => {
  openModel.mockReset();
  alert.mockReset();
  now = 1_000;
});
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

async function fixture() {
  const server = fakeProjection([schema, login, menu]);
  const local = await device(server.transport);
  cleanups.push(local.close);
  openModel.mockResolvedValue(local.model);
  await download(local.model);
  await local.replica.write((tx) => tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", ["page:" + database.id, JSON.stringify(database)]));
  const store = new LinkedPageStore(identity, () => now);
  cleanups.push(store.follow());
  const shown = (...ids: string[]) => ids.map((id) => [store.title(id), store.item(id)?.key]);
  return { ...local, server, store, shown };
}
const answers = (known: ServedPages) =>
  vi.fn(async (ids: readonly string[], _signal?: AbortSignal): Promise<ServedPages> => new Map(ids.map((id) => [id, known.get(id) ?? null])));

it("shows pages and items kept here without a connection, read together, and follows a rename and a loss of access", async () => {
  const { model, server, replica, store, shown } = await fixture();
  store.update(pages, undefined);
  const read = vi.spyOn(model, "readLinkedItems");
  expect(shown("plans", "login", "menu", "elsewhere")).toEqual([["Plans", undefined], [undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  await vi.waitFor(() => expect(shown("login", "menu")).toEqual([["Fix login", "WEB-12"], ["Café menu", "WEB-13"]]));
  expect(read).toHaveBeenCalledTimes(1);
  // Not said to be missing: nobody could be asked.
  expect(shown("elsewhere")).toEqual([[false, undefined]]);
  await model.setCells(selection, "login", { name: "Fix sign-in" });
  await vi.waitFor(() => expect(shown("login")).toEqual([["Fix sign-in", "WEB-12"]]));
  server.next([{ op: "remove", key: mobileDatabaseFrameKey(menu) }]);
  await model.refresh(selection);
  await vi.waitFor(() => expect(shown("menu")).toEqual([[false, undefined]]));
  await replica.write((tx) => markReset(tx, "grants_changed"));
  await vi.waitFor(() => expect(shown("login")).toEqual([[false, undefined]]));
});

it("asks the server for items that are not here, and shows one that is not for this reader as one that is gone", async () => {
  const { store, shown, replica } = await fixture();
  const server = answers(new Map([["far", { title: "Far away", databaseId: "other", item: { key: "APP-7", status: open } }]]));
  store.update(pages, server);
  shown("login", "plans", "far", "hidden", "gone");
  await vi.waitFor(() => expect(shown("far")).toEqual([["Far away", "APP-7"]]));
  expect(shown("hidden", "gone")).toEqual([[null, undefined], [null, undefined]]);
  expect(server.mock.calls.map(([ids]) => ids)).toEqual([["far", "hidden", "gone"]]);
  expect(await store.find("far")).toEqual({ databaseId: "other" });
  expect(await store.find("hidden")).toBe("gone");
  expect(await store.find("gone")).toBe("gone");
  // Nothing of the answer outlives the account's access.
  store.update(pages, undefined);
  await replica.write((tx) => markReset(tx, "grants_changed"));
  await vi.waitFor(() => expect(shown("far", "hidden")).toEqual([[false, undefined], [false, undefined]]));
});

it("keeps no answer that was asked for before the account's access is read anew", async () => {
  const { store, shown, replica } = await fixture();
  const waiting: (() => void)[] = [];
  const server = vi.fn(
    (ids: readonly string[], _signal?: AbortSignal) => new Promise<ServedPages>((answer) => waiting.push(() => answer(new Map(ids.map((id) => [id, { title: "Far away" }]))))),
  );
  store.update(pages, server);
  shown("login", "far");
  await vi.waitFor(() => expect(shown("login")).toEqual([["Fix login", "WEB-12"]]));
  // One for what the text shows, one for a tap.
  const found = store.find("far");
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  await replica.write((tx) => markReset(tx, "grants_changed"));
  await vi.waitFor(() => expect(shown("login")).toEqual([[false, undefined]]));
  expect(server.mock.calls[0]![1]!.aborted).toBe(true);
  for (const answer of waiting) answer();
  await found;
  await new Promise((resolve) => setTimeout(resolve));
  expect(shown("far")).toEqual([[false, undefined]]);
});

it("asks the server for nothing but IDs, so that one that is none spoils no other", async () => {
  const request = vi.fn(async (_path: string) => ({ data: { pages: [{ id: "far", kind: "page", parentId: null, title: "Far away" }], unavailable: [], items: {} } }));
  const connection = { forAccount: () => ({ request }) } as never;
  const none = "x".repeat(65);
  expect(await linkedPagesOnServer(connection, identity, "here", ["far", none])).toEqual(new Map([["far", { title: "Far away" }], [none, null]]));
  expect(await linkedPagesOnServer(connection, identity, "here", [none])).toEqual(new Map([[none, null]]));
  expect(request.mock.calls.map(([path]) => path)).toEqual(["/api/pages/here/links?ids=far"]);
});

it("shows an item whose status is of a category only a newer server knows", async () => {
  const status = { ...open, group: "paused" };
  const data = { pages: [{ id: "far", kind: "row", parentId: "other", title: "Far away" }], unavailable: [], items: { far: { key: "APP-7", status } } };
  const connection = { forAccount: () => ({ request: vi.fn(async () => ({ status: 200, data })) }) } as unknown as Parameters<typeof linkedPagesOnServer>[0];
  expect(await linkedPagesOnServer(connection, identity, "here", ["far"])).toEqual(new Map([["far", { title: "Far away", databaseId: "other", item: { key: "APP-7", status } }]]));
});

it("asks again when the connection returns, and when an answer is old and something changes", async () => {
  const { store, shown, model } = await fixture();
  const failing = vi.fn(async () => Promise.reject(new Error("offline")));
  store.update(pages, failing);
  shown("far");
  await vi.waitFor(() => expect(shown("far")).toEqual([[false, undefined]]));
  expect(failing).toHaveBeenCalledTimes(1);
  store.update(pages, undefined);
  const server = answers(new Map([["far", { title: "Far away" }]]));
  store.update(pages, server);
  await vi.waitFor(() => expect(shown("far")).toEqual([["Far away", undefined]]));
  await model.setCells(selection, "login", { name: "One" });
  await vi.waitFor(() => expect(shown("login")).toEqual([["One", "WEB-12"]]));
  expect(server).toHaveBeenCalledTimes(1);
  now += SERVED_FOR;
  await model.setCells(selection, "login", { name: "Two" });
  await vi.waitFor(() => expect(server).toHaveBeenCalledTimes(2));
});

it("opens what is here at once and what the server gives, and says why it opens nothing else", async () => {
  const { store, shown } = await fixture();
  store.update(pages, undefined);
  shown("login");
  await vi.waitFor(() => expect(shown("login")).toEqual([["Fix login", "WEB-12"]]));
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: document,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    addEventListener() {},
    textContent: "",
  });
  const opened = vi.fn();
  let go!: NonNullable<ReturnType<typeof useOpenLinked>>;
  const find = (id: string) => store.find(id);
  function UI() {
    go = useOpenLinked(find, opened)!;
    return null;
  }
  await act(async () => root.render(<UI />));
  go("login", "block");
  go("plans");
  expect(opened.mock.calls.map(([target]) => target)).toMatchObject([
    { type: "page", id: "login", databaseId: selection.databaseId },
    { type: "page", id: "plans" },
  ]);
  // Without a connection it is not said to be missing.
  await act(async () => go("far"));
  await vi.waitFor(() => expect(alert).toHaveBeenLastCalledWith("mobileItem.notHere", "mobileItem.notHereHelp"));
  store.update(pages, answers(new Map([["far", { title: "Far away", databaseId: "other" }]])));
  await act(async () => go("far"));
  await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(3));
  expect(opened.mock.lastCall![0]).toMatchObject({ id: "far", databaseId: "other" });
  for (const id of ["hidden", "gone"]) {
    alert.mockReset();
    await act(async () => go(id));
    await vi.waitFor(() => expect(alert.mock.calls).toEqual([["page.notFound", "page.notFoundHelp"]]));
  }
  // An answer that comes after the page was left opens nothing.
  go("far");
  await act(async () => root.unmount());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(opened).toHaveBeenCalledTimes(3);
});
