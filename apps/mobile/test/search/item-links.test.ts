// The address of an item by its key (/item/WEB-12): what the app reads in it, and whom it asks.
import { expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { linkTarget } from "../../src/document/read/model";
import { findItems, itemAddress, itemKeyOf, itemsOnServer, onServer, type ItemMatch } from "../../src/search/itemLinks";
import { openNotificationTarget, queueNotificationTarget } from "../../src/notifications/navigation";

const match = (id: string, shown = "WEB-12"): ItemMatch => ({ id, databaseId: "tasks", shown, title: "Item " + id, icon: null, path: ["Tasks"] });
const signal = new AbortController().signal;

it("reads the key in an address, alone or on a server", () => {
  expect(itemKeyOf("/item/WEB-12")).toBe("WEB-12");
  expect(itemKeyOf("https://notes.example/item/web-12/?x=1#y")).toBe("web-12");
  expect(itemKeyOf("/item/%C3%84B-1")).toBe("ÄB-1");
  expect(itemKeyOf("/item/%E0%A4%A")).toBe("%E0%A4%A");
  for (const href of ["/item/", "/items/WEB-12", "/page/item/WEB-12", "https://notes.example/x/item", "WEB-12", "mailto:item/WEB-12"]) expect(itemKeyOf(href)).toBeUndefined();
});

it("a link in a document leads to the item, one of another server to the browser", () => {
  expect(linkTarget("/item/WEB-12")).toEqual({ kind: "item", href: "/item/WEB-12" });
  expect(linkTarget("https://notes.example/item/WEB-12")).toEqual({ kind: "item", href: "https://notes.example/item/WEB-12" });
  expect(onServer("/item/WEB-12", "https://notes.example")).toBe(true);
  expect(onServer("https://notes.example/item/WEB-12", "https://notes.example")).toBe(true);
  expect(onServer("https://notes.example.org/item/WEB-12", "https://notes.example")).toBe(false);
  expect(onServer("http://notes.example/item/WEB-12", "https://notes.example")).toBe(false);
});

it("opens the app at an item from its own address and from the web's, and nothing else", () => {
  expect(itemAddress("nibloft://item/WEB-12")).toBe("/item/WEB-12");
  expect(itemAddress("nibloft://open?url=" + encodeURIComponent("https://notes.example/item/WEB-12"))).toBe("https://notes.example/item/WEB-12");
  for (const url of [
    "nibloft://open?url=" + encodeURIComponent("https://notes.example/page/1"),
    "nibloft://open?url=" + encodeURIComponent("javascript:/item/WEB-12"),
    "nibloft://open?url=https://a.example/item/A-1&url=https://b.example/item/A-1",
    "nibloft://account/item",
    "nibloft://sign-in",
  ])
    expect(itemAddress(url)).toBeUndefined();
});

it("an address waits for the window of its account, and opens once", () => {
  const identity = { issuer: "https://notes.example", instanceId: "a".repeat(32), userId: "member" };
  const target = { account: identity, destination: { item: "/item/WEB-12" } };
  queueNotificationTarget(target);
  const page = vi.fn();
  const item = vi.fn();
  openNotificationTarget(target, { identity: { ...identity, userId: "other" }, state: "online" }, true, () => {}, page, undefined, item);
  expect(item).not.toHaveBeenCalled();
  openNotificationTarget(target, { identity, state: "online" }, true, () => {}, page, undefined, item);
  expect(item.mock.calls).toEqual([["/item/WEB-12"]]);
  expect(page).not.toHaveBeenCalled();
});

it("the server has the last word while it answers, also when it finds nothing", async () => {
  const here = vi.fn(async () => [match("old copy")]);
  expect(await findItems(" web-12", { here, ask: async (key) => [match(key)] })).toEqual({ matches: [match("WEB-12")] });
  expect(await findItems("WEB-12", { here, ask: async () => [] })).toEqual({ matches: [] });
  expect(here).not.toHaveBeenCalled();
});

it("the copies answer without a connection, when the server fails, and when it takes too long", async () => {
  const here = async () => [match("copy")];
  const found = { matches: [match("copy")], partial: true };
  expect(await findItems("WEB-12", { here })).toEqual(found);
  expect(await findItems("WEB-12", { here, ask: () => Promise.reject(new ConnectionError("offline")) })).toEqual(found);
  let given: AbortSignal | undefined;
  expect(await findItems("WEB-12", { here, pause: 5, ask: (_key, wait) => ((given = wait), new Promise(() => {})) })).toEqual(found);
  expect(given!.aborted).toBe(true);
});

it("waits for a slow server when the copies have nothing", async () => {
  const ask = () => new Promise<ItemMatch[]>((resolve) => setTimeout(() => resolve([match("server")]), 30));
  expect(await findItems("WEB-12", { here: async () => [], pause: 5, ask })).toEqual({ matches: [match("server")] });
  expect(await findItems("WEB-12", { here: async () => [] })).toEqual({ matches: [], partial: true });
});

it("asks nobody about a text that isn't a key", async () => {
  const ask = vi.fn();
  expect(await findItems("WEB", { here: ask, ask })).toEqual({ matches: [] });
  expect(ask).not.toHaveBeenCalled();
});

it("reads the server's answer, and takes its 404 for no item", async () => {
  const one = { id: "a", databaseId: "tasks", databaseTitle: "Tasks", workspaceId: "space", title: "A", icon: null, path: [] as string[], key: "OLD-1", shown: "WEB-12", current: false };
  const request = vi.fn();
  const client = { forAccount: () => ({ request }) } as unknown as Parameters<typeof itemsOnServer>[0];
  const identity = { issuer: "https://notes.example", instanceId: "a".repeat(32), userId: "member" };
  request.mockResolvedValueOnce({ status: 200, notModified: false, data: { matches: [one, { ...one, id: "b", databaseTitle: null, path: ["Area"] }] } });
  expect(await itemsOnServer(client, identity, "OLD-1", signal)).toEqual([
    { id: "a", databaseId: "tasks", workspaceId: "space", shown: "WEB-12", title: "A", icon: null, path: ["Tasks"] },
    { id: "b", databaseId: "tasks", workspaceId: "space", shown: "WEB-12", title: "A", icon: null, path: ["Area"] },
  ]);
  expect(request.mock.calls[0]![0]).toBe("/api/items/by-key/OLD-1");
  request.mockRejectedValueOnce(new ConnectionError("api_error", { status: 404 }));
  expect(await itemsOnServer(client, identity, "OLD-1", signal)).toEqual([]);
  request.mockRejectedValueOnce(new ConnectionError("server_error", { status: 500 }));
  await expect(itemsOnServer(client, identity, "OLD-1", signal)).rejects.toThrow(ConnectionError);
  request.mockResolvedValueOnce({ status: 200, notModified: false, data: { matches: [{ id: "a" }] } });
  await expect(itemsOnServer(client, identity, "OLD-1", signal)).rejects.toThrow(ConnectionError);
});
