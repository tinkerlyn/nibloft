import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let ws: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
});

const links = async (pageId: string) =>
  ((await boris.get(`/api/pages/${pageId}/content`)).json().content.content as { content?: { type: string; attrs: { pageId: string } }[] }[])
    .flatMap((n) => n.content ?? [])
    .filter((n) => n.type === "pageLink")
    .map((n) => n.attrs.pageId);

describe("inbox", () => {
  it("drops notes in the inbox, titled by their first line, with the link at the end", async () => {
    const empty = (await boris.get("/api/inbox")).json();
    expect(empty.items).toEqual([]);
    const inbox = (await boris.get(`/api/pages/${empty.pageId}`)).json().page;
    // It belongs to the account, in the user's private space, not to a space they share.
    const own = (await boris.get("/api/account-space")).json().id;
    expect(own).not.toBe(ws);
    expect(inbox).toMatchObject({ title: "Boîte de réception", icon: "📥", workspaceId: own, parentId: null });

    const a = (await boris.post("/api/inbox", { text: "# Acheter du pain\nAvant **19h**" })).json().page;
    expect(a.title).toBe("Acheter du pain");
    expect((await boris.get(`/api/pages/${a.id}/content`)).json().markdown.trim()).toBe("Avant **19h**");
    const b = (await boris.post("/api/inbox", { title: "Un article", text: "", url: "https://example.com/a" })).json().page;
    expect((await boris.get(`/api/pages/${b.id}/content`)).json().markdown).toContain("https://example.com/a");
    const c = (await boris.post("/api/inbox", { url: "https://example.com/b" })).json().page;
    expect(c.title).toBe("https://example.com/b");

    const { pageId, items } = (await boris.get("/api/inbox")).json();
    expect(pageId).toBe(empty.pageId);
    expect(items.map((i: { id: string }) => i.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(await links(pageId)).toEqual([a.id, b.id, c.id]);

    expect((await boris.post("/api/inbox", { text: "  " })).statusCode).toBe(400);
  });

  it("moves a page's link with it when it is filed elsewhere", async () => {
    const note = (await boris.post("/api/inbox", { text: "Idée" })).json().page;
    const { pageId: inbox } = (await boris.get("/api/inbox")).json();
    const projects = await boris.createPage(ws, "Projets");
    expect((await boris.post(`/api/pages/${note.id}/move`, { parentId: projects, workspaceId: ws })).statusCode).toBe(200);
    expect(await links(inbox)).toEqual([]);
    expect(await links(projects)).toEqual([note.id]);
    expect((await boris.get("/api/inbox")).json().items).toEqual([]);
    // To the root: the link goes, none comes.
    await boris.post(`/api/pages/${note.id}/move`, { parentId: null });
    expect(await links(projects)).toEqual([]);
  });

  it("comes back if it was deleted", async () => {
    const first = (await boris.get("/api/inbox")).json().pageId;
    await boris.delete(`/api/pages/${first}`);
    const second = (await boris.get("/api/inbox")).json().pageId;
    expect(second).not.toBe(first);
  });

  it("sends notes under the page chosen instead, and back to the inbox once it is gone", async () => {
    const notes = await boris.createPage(ws, "Notes");
    expect((await boris.put("/api/inbox/target", { target: { pageId: notes, values: {} } })).statusCode).toBe(200);
    expect((await boris.get("/api/inbox/target")).json()).toMatchObject({ target: { pageId: notes }, page: { id: notes, kind: "page", title: "Notes" } });

    const note = (await boris.post("/api/inbox", { text: "Idée\nDétails" })).json().page;
    expect(note).toMatchObject({ parentId: notes, title: "Idée" });
    expect(await links(notes)).toEqual([note.id]);

    await boris.delete(`/api/pages/${notes}`);
    expect((await boris.get("/api/inbox/target")).json().page).toBeNull();
    const next = (await boris.post("/api/inbox", { text: "Autre" })).json().page;
    expect(next.parentId).toBe((await boris.get("/api/inbox")).json().pageId);

    expect((await boris.put("/api/inbox/target", { target: null })).json().target).toBeNull();
    expect((await boris.put("/api/inbox/target", { target: { pageId: "nope", values: {} } })).statusCode).toBe(400);
  });

  it("adds a row to the database chosen, with its columns preset", async () => {
    const database = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "Notes" })).json().database;
    const prop = async (name: string, type: string, config = {}) =>
      (await boris.post(`/api/databases/${database.id}/properties`, { name, type, config })).json().property.id;
    const date = await prop("Date", "date");
    const kind = await prop("Type", "select", { options: [{ id: "idea", name: "Idée", color: "green" }] });
    const author = await prop("Auteur", "text");
    const title = database.properties.find((p: { type: string }) => p.type === "title").id;

    const target = { pageId: database.id, values: { [date]: "today", [kind]: "Idée", [author]: "{{user}}", [title]: "ignored", unknown: "x" } };
    const saved = (await boris.put("/api/inbox/target", { target })).json().target;
    expect(saved.values).toEqual({ [date]: "today", [kind]: "Idée", [author]: "{{user}}" });

    const note = (await boris.post("/api/inbox", { text: "Lire ce livre\nChapitre 3", now: "2027-01-23T09:30" })).json().page;
    expect(note).toMatchObject({ parentId: database.id, kind: "row", title: "Lire ce livre" });
    const row = (await boris.get(`/api/databases/${database.id}`)).json().database.rows.find((r: { id: string }) => r.id === note.id);
    expect(row.values[date]).toEqual({ start: "2027-01-23", end: null });
    expect(row.values[kind]).toBe("idea");
    expect(row.values[author]).toBe("Boris");
    expect((await boris.get(`/api/pages/${note.id}/content`)).json().markdown.trim()).toBe("Chapitre 3");
    // The inbox was never needed.
    expect((await boris.get("/api/inbox")).json().items).toEqual([]);

    // A value that can't be read is refused when saved, and left out when a column changes later.
    const bad = await boris.put("/api/inbox/target", { target: { pageId: database.id, values: { [date]: "un jour" } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toContain("Date");
    await boris.patch(`/api/databases/${database.id}/properties/${kind}`, { config: { options: [] } });
    const later = await boris.post("/api/inbox", { text: "Encore" });
    expect(later.statusCode, later.body).toBe(200);
    expect(later.json().page).toMatchObject({ parentId: database.id, title: "Encore" });
  });
});

describe("sidebar", () => {
  it("keeps the items hidden with the account", async () => {
    expect((await boris.get("/api/auth/me")).json().user.sidebarHidden).toEqual([]);
    const res = await boris.put("/api/auth/me/sidebar", { hidden: ["graph", "reminders", "graph"] });
    expect(res.json().user.sidebarHidden).toEqual(["graph", "reminders"]);
    expect((await boris.get("/api/auth/me")).json().user.sidebarHidden).toEqual(["graph", "reminders"]);
    expect((await boris.put("/api/auth/me/sidebar", { hidden: ["account"] })).statusCode).toBe(400);
  });
});
