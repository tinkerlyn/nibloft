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

describe("quick capture", () => {
  it("asks for a destination and leaves the legacy listing empty", async () => {
    const required = await boris.post("/api/inbox", { text: "Still a draft" });
    expect(required.statusCode).toBe(409);
    expect(required.json().error).toBe("capture_destination_required");
    expect((await boris.get("/api/inbox")).json()).toEqual({ pageId: null, items: [] });
    expect((await boris.get("/api/capture/target")).json()).toEqual({ target: null, page: null });
    expect((await boris.post("/api/capture", { text: " " })).statusCode).toBe(400);
  });

  it("records subpages and refuses the next capture if the destination disappears", async () => {
    const notes = await boris.createPage(ws, "Notes");
    expect((await boris.put("/api/capture/target", { target: { pageId: notes } })).statusCode).toBe(200);
    expect((await boris.get("/api/capture/target")).json()).toMatchObject({ target: { pageId: notes }, page: { id: notes, kind: "page", title: "Notes" } });

    const note = (await boris.post("/api/inbox", { text: "# Acheter du pain\nAvant **19h**", url: "https://example.test/recipe" })).json().page;
    expect(note).toMatchObject({ parentId: notes, title: "Acheter du pain" });
    expect(await links(notes)).toEqual([note.id]);
    expect((await boris.get(`/api/pages/${note.id}/content`)).json().markdown).toContain("Avant **19h**");

    const filed = await boris.createPage(ws, "Filed");
    expect((await boris.post(`/api/pages/${note.id}/move`, { parentId: filed })).statusCode).toBe(200);
    expect(await links(notes)).toEqual([]);
    expect(await links(filed)).toEqual([note.id]);

    await boris.delete(`/api/pages/${notes}`);
    expect((await boris.get("/api/capture/target")).json().page).toBeNull();
    const next = await boris.post("/api/inbox", { text: "Autre" });
    expect(next.statusCode).toBe(409);
    expect(next.json().error).toBe("capture_destination_unavailable");
    expect((await boris.put("/api/capture/target", { target: null })).json().target).toBeNull();
    expect((await boris.put("/api/capture/target", { target: { pageId: "nope" } })).statusCode).toBe(400);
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
    // The legacy listing remains empty.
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
    const res = await boris.put("/api/auth/me/sidebar", { hidden: ["graph", "inbox", "reminders", "graph"] });
    expect(res.json().user.sidebarHidden).toEqual(["graph", "reminders"]);
    expect((await boris.get("/api/auth/me")).json().user.sidebarHidden).toEqual(["graph", "reminders"]);
    expect((await boris.put("/api/auth/me/sidebar", { hidden: ["account"] })).statusCode).toBe(400);
  });
});
