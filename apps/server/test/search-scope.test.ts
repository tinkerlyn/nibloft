import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/**
 * One instance shared by people who don't know each other: everyone's pages contain the same word, and other people's
 * rank higher. Search must still find what each person can read, and only that.
 */

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let carol: Client;
let gina: Client;
let ids: Record<string, string>;
let aliceDb: string;
let aliceFile: string;
let aliceNote: string;

type Hit = { id: string; title: string; kind: string; file?: { id: string }; annotation?: { id: string }; snippet: string };

const find = async (c: Client, params: Record<string, string>, headers: Record<string, string> = {}) => {
  const res = await c.request("GET", `/api/search?${new URLSearchParams({ limit: "50", ...params })}`, undefined, headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().results as Hit[];
};
/** A result's key: the page, or the file or annotation it leads to. */
const key = (h: Hit) => (h.annotation ? `note:${h.annotation.id}` : h.file ? `file:${h.file.id}` : h.id);
const keys = async (c: Client, params: Record<string, string>, headers?: Record<string, string>) => (await find(c, params, headers)).map(key).sort();

/** Pages written straight into the database (fast): short, with the word in the title and three times in the text. */
function noisePages(workspaceId: string, createdBy: string, n: number, kind = "page", title = "Zephyr"): string[] {
  const insert = app.db.$client.prepare(`INSERT INTO pages (id, workspace_id, kind, title, content_text, created_by) VALUES (?, ?, ?, ?, ?, ?)`);
  const made: string[] = [];
  app.db.$client.transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      insert.run(id, workspaceId, kind, `${title} ${i}`, "zephyr zephyr zephyr", createdBy);
      made.push(id);
    }
  })();
  return made;
}

function attachFile(pageId: string, filename: string, text: string, createdBy: string): string {
  const id = randomUUID();
  app.db.$client
    .prepare(
      `INSERT INTO attachments (id, page_id, filename, mime_type, size, text, text_status, created_by) VALUES (?, ?, ?, 'application/pdf', 1, ?, 'done', ?)`,
    )
    .run(id, pageId, filename, text, createdBy);
  return id;
}

function annotate(attachmentId: string, comment: string, createdBy: string): string {
  const id = randomUUID();
  app.db.$client
    .prepare(
      `INSERT INTO file_annotations (id, attachment_id, kind, color, page, anchor, comment, seq, created_by, updated_at)
       VALUES (?, ?, 'note', 'yellow', 0, '{"v":1}', ?, 1, ?, ?)`,
    )
    .run(id, attachmentId, comment, createdBy, Date.now());
  return id;
}

const long = (word: string) => `${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(20)}${word} ${"Sed do eiusmod tempor. ".repeat(20)}`;
/** The page's text and what the search finds of it, which are always written together. */
const setText = (id: string, text: string) =>
  app.db.$client
    .prepare(`UPDATE pages SET content_json = ?, content_text = ? WHERE id = ?`)
    .run(JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }), text, id);

beforeAll(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  carol = await inviteUser(app, boris, { name: "Carol", email: "carol@example.com", password: "carol-password" });
  const [borisId, aliceId, carolId] = [await boris.id(), await alice.id(), await carol.id()];
  const [borisWs, aliceWs, carolWs] = [await boris.personalWorkspace(), await alice.personalWorkspace(), await carol.personalWorkspace()];

  // Alice's own: a page where the word is lost in a long text, a database row, a file and an annotation of it.
  const notes = await alice.createPage(aliceWs, "Mes notes");
  setText(notes, long("zephyr"));
  const d = (await alice.post("/api/databases", { workspaceId: aliceWs, parentId: null, title: "Factures" })).json().database;
  aliceDb = d.id;
  const client = (await alice.post(`/api/databases/${d.id}/properties`, { name: "Client", type: "text", config: {} })).json().property;
  const row = (await alice.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Facture 1", [client.id]: long("Zephyr") } })).json().row.id;
  aliceFile = attachFile(notes, "releve.pdf", long("zephyr"), aliceId);
  aliceNote = annotate(aliceFile, long("zephyr"), aliceId);

  // Shared with Alice by Boris, from his personal space: a page and its subpage directly, another through a group.
  const direct = await boris.createPage(borisWs, "Plan partagé");
  const sub = await boris.createPage(borisWs, "Sous-plan", direct);
  const viaGroup = await boris.createPage(borisWs, "Plan du groupe");
  const secret = await boris.createPage(borisWs, "Plan secret");
  for (const id of [direct, sub, viaGroup, secret]) setText(id, long("zephyr"));
  await boris.put(`/api/pages/${direct}/shares`, { userId: aliceId, role: "viewer" });
  const group = (await boris.post("/api/admin/groups", { name: "Lecteurs" })).json().group.id;
  await boris.put(`/api/admin/groups/${group}/members`, { userId: aliceId });
  await boris.put(`/api/pages/${viaGroup}/group-shares`, { groupId: group, role: "viewer" });

  // Spaces Alice is in: one directly, one through the group.
  const team = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
  await boris.put(`/api/workspaces/${team}/members`, { userId: aliceId, role: "editor" });
  const teamPage = await boris.createPage(team, "Compte rendu");
  const groupSpace = (await boris.post("/api/workspaces", { name: "Groupe" })).json().workspace.id;
  await boris.put(`/api/workspaces/${groupSpace}/groups`, { groupId: group, role: "viewer" });
  const groupPage = await boris.createPage(groupSpace, "Réunion du groupe");
  for (const id of [teamPage, groupPage]) setText(id, long("zephyr"));

  // A space for clients, where Gina is a guest on one page.
  const clients = (await boris.post("/api/workspaces", { name: "Clients" })).json().workspace.id;
  const project = await boris.createPage(clients, "Projet client");
  const annex = await boris.createPage(clients, "Annexe", project);
  const internal = await boris.createPage(clients, "Budget interne");
  for (const id of [project, annex, internal]) setText(id, long("zephyr"));
  const invite = (await boris.post(`/api/pages/${project}/guests`, { email: "gina@dehors.fr", role: "viewer" })).json();
  gina = new Client(app);
  const accepted = await gina.post(`/api/invitations/${invite.url.split("/invite/")[1]}/accept`, {
    name: "Gina",
    email: "gina@dehors.fr",
    password: "gina-password",
    locale: "fr",
  });
  expect(accepted.statusCode, accepted.body).toBe(200);

  // Everybody else's pages, files and annotations, newer and ranking higher: more than the candidates kept.
  const borisNoise = noisePages(borisWs, borisId, 350);
  noisePages(carolWs, carolId, 150);
  noisePages(clients, borisId, 350);
  // Databases named to come before Alice's in alphabetical order.
  noisePages(carolWs, carolId, 2100, "database", "Archives");
  const files = borisNoise.slice(0, 350).map((p, i) => attachFile(p, `zephyr-${i}.pdf`, "zephyr zephyr", borisId));
  for (const f of files) annotate(f, "zephyr zephyr", borisId);

  ids = {
    notes,
    row,
    direct,
    sub,
    viaGroup,
    secret,
    team,
    teamPage,
    groupSpace,
    groupPage,
    clients,
    project,
    annex,
    internal,
    borisWs,
    aliceWs,
    borisId,
    aliceId,
  };
}, 60_000);

afterAll(() => app.close());

describe("search on an instance shared by many people", () => {
  it("finds the user's own pages, rows, files and annotations, and what is shared with them, and nothing else", async () => {
    const expected = [ids.notes, ids.row, `file:${aliceFile}`, `note:${aliceNote}`, ids.direct, ids.sub, ids.viaGroup, ids.teamPage, ids.groupPage].sort();
    expect(await keys(alice, { q: "zephyr" })).toEqual(expected);
    // The extracts still mark the word.
    const hits = await find(alice, { q: "zephyr" });
    for (const h of hits) expect(h.snippet, key(h)).toMatch(/\u0001zephyr\u0002/i);
  });

  it("gives a guest only the pages shared with them", async () => {
    expect(await keys(gina, { q: "zephyr" })).toEqual([ids.project, ids.annex].sort());
    expect(await keys(gina, { editedSince: "7d" })).toEqual([ids.project, ids.annex].sort());
  });

  it("applies the filters within what the user can read", async () => {
    expect(await keys(alice, { q: "zephyr", kind: "file" })).toEqual([`file:${aliceFile}`, `note:${aliceNote}`].sort());
    expect(await keys(alice, { q: "zephyr", kind: "row" })).toEqual([ids.row]);
    expect(await keys(alice, { q: "zephyr", databaseId: aliceDb })).toEqual([ids.row]);
    expect(await keys(alice, { q: "zephyr", kind: "page" })).toEqual([ids.notes, ids.direct, ids.sub, ids.viaGroup, ids.teamPage, ids.groupPage].sort());
    expect(await keys(alice, { q: "zephyr", workspaceId: ids.team })).toEqual([ids.teamPage]);
    expect(await keys(alice, { q: "zephyr", workspaceId: ids.borisWs })).toEqual([ids.direct, ids.sub, ids.viaGroup].sort());
    expect(await keys(alice, { q: "zephyr", workspaceId: ids.clients })).toEqual([]);
    expect(await keys(alice, { q: "zephyr", authorId: ids.borisId })).toEqual([ids.direct, ids.sub, ids.viaGroup, ids.teamPage, ids.groupPage].sort());
    expect(await keys(alice, { q: "zephyr", authorId: ids.aliceId, kind: "page" })).toEqual([ids.notes]);
    expect(await keys(alice, { q: "zephyr", editedSince: "7d", kind: "page" })).toEqual(
      [ids.notes, ids.direct, ids.sub, ids.viaGroup, ids.teamPage, ids.groupPage].sort(),
    );
  });

  it("lists the user's recent pages without words, however many others changed since", async () => {
    const recent = await keys(alice, { editedSince: "7d", kind: "page" });
    expect(recent).toEqual([ids.notes, ids.direct, ids.sub, ids.viaGroup, ids.teamPage, ids.groupPage].sort());
    expect(await keys(alice, { workspaceId: ids.borisWs })).toEqual([ids.direct, ids.sub, ids.viaGroup].sort());
  });

  it("keeps to the spaces of a personal token", async () => {
    const token = async (workspaceIds: string[]) => ({
      authorization: `Bearer ${(await alice.post("/api/tokens", { name: "Agent", workspaceIds, readOnly: true, expiresInDays: null })).json().token}`,
    });
    const own = await token([ids.aliceWs]);
    expect(await keys(new Client(app), { q: "zephyr" }, own)).toEqual([ids.notes, ids.row, `file:${aliceFile}`, `note:${aliceNote}`].sort());
    // The pages shared with Alice in Boris's space are outside this token's spaces.
    const team = await token([ids.team]);
    expect(await keys(new Client(app), { q: "zephyr" }, team)).toEqual([ids.teamPage]);
    expect(await keys(new Client(app), { editedSince: "7d" }, team)).toEqual([ids.teamPage]);
  });

  it("finds the same with many pages in reach (another way of narrowing)", async () => {
    // A space of Alice's with more pages than are listed before the full-text search (FEW_PAGES), none with the word.
    const archives = (await boris.post("/api/workspaces", { name: "Archives" })).json().workspace.id;
    await boris.put(`/api/workspaces/${archives}/members`, { userId: ids.aliceId, role: "viewer" });
    const insert = app.db.$client.prepare(`INSERT INTO pages (id, workspace_id, title, content_text) VALUES (?, ?, 'Archive', 'lorem ipsum')`);
    app.db.$client.transaction(() => {
      for (let i = 0; i < 5100; i++) insert.run(randomUUID(), archives);
    })();
    try {
      expect(await keys(alice, { q: "zephyr" })).toEqual(
        [ids.notes, ids.row, `file:${aliceFile}`, `note:${aliceNote}`, ids.direct, ids.sub, ids.viaGroup, ids.teamPage, ids.groupPage].sort(),
      );
      expect(await keys(alice, { q: "zephyr", kind: "file" })).toEqual([`file:${aliceFile}`, `note:${aliceNote}`].sort());
    } finally {
      // Out of the space again, for the other tests (deleting its pages one by one would take long).
      await boris.delete(`/api/workspaces/${archives}/members/${ids.aliceId}`);
    }
  }, 30_000);

  it("lists the user's databases for the filter, however many others have", async () => {
    const dbs = (await alice.get("/api/search/databases")).json().databases as { id: string }[];
    expect(dbs.map((d) => d.id)).toEqual([aliceDb]);
  });
});
