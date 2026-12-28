import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ButtonConfigInput } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { RUN_FORMULA_WORK } from "../src/buttons.js";
import { pages, publicForms } from "../src/db/schema.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let team: string;
let db: string;
let col: Record<string, string>;
const NOW = "2026-11-02T08:30";

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  team = (await boris.post("/api/workspaces", { name: "Maison" })).json().workspace.id;
  const database = (await boris.post("/api/databases", { workspaceId: team, parentId: null, title: "Dépenses" })).json().database;
  db = database.id;
  col = { Nom: database.properties.find((p: { type: string }) => p.type === "title").id };
  for (const [name, type, config] of [
    ["Montant", "number", {}],
    [
      "Statut",
      "select",
      {
        options: [
          { id: "a", name: "À payer" },
          { id: "b", name: "Payé" },
        ],
      },
    ],
    ["Date", "date", {}],
    ["Qui", "person", {}],
    ["Fait", "checkbox", {}],
  ] as const) {
    col[name] = (await boris.post(`/api/databases/${db}/properties`, { name, type, config })).json().property.id;
  }
});

afterEach(async () => {
  await app.close();
});

/** A page holding one button block. */
async function pageWithButton(config: ButtonConfigInput, title = "Tableau de bord") {
  const page = await boris.createPage(team, title);
  await saveButton(boris, page, config);
  return page;
}

async function saveButton(client: Client, page: string, config: ButtonConfigInput) {
  const content = { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config: { label: "Ajouter", ...config } } }] };
  expect((await client.put(`/api/pages/${page}/content`, { content })).statusCode).toBe(200);
}

const publishForm = (client: Client, pageId: string, config: ButtonConfigInput) =>
  client.put("/api/buttons/public-link", { pageId, blockId: "btn-1", publish: { label: "Ajouter", ...config } });

const run = (c: Client, body: Record<string, unknown>) => c.post("/api/buttons/run", { now: NOW, ...body });

describe("buttons", () => {
  it("add a row from a form's answers, then open it", async () => {
    const page = await pageWithButton({
      form: {
        title: "Nouvelle dépense",
        fields: [
          { id: "f1", label: "Quoi", type: "text", required: true },
          { id: "f2", label: "Montant", type: "number", required: true },
          { id: "f3", label: "Payée", type: "checkbox", required: false },
        ],
      },
      steps: [
        {
          type: "add_row",
          databaseId: db,
          values: {
            [col.Nom!]: "{{form.Quoi}}",
            [col.Montant!]: "{{form.Montant}}",
            [col.Statut!]: "À payer",
            [col.Date!]: "{{today}}",
            [col.Qui!]: "me",
            [col.Fait!]: "{{form.Payée}}",
          },
          content: "Saisie par {{user}} depuis « {{page.title}} ».",
          open: true,
        },
      ],
    });

    const missing = await run(boris, { source: { kind: "block", pageId: page, blockId: "btn-1" }, form: { f2: 12 } });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().message).toBe("« Quoi » est obligatoire.");

    const res = await run(boris, { source: { kind: "block", pageId: page, blockId: "btn-1" }, form: { f1: "Boulangerie", f2: "4,20", f3: true } });
    expect(res.statusCode, res.body).toBe(200);
    const { created, open } = res.json();
    expect(created).toEqual([{ id: expect.any(String), title: "Boulangerie" }]);
    expect(open).toBe(`/page/${created[0].id}`);

    const row = (await boris.get(`/api/databases/${db}/rows/${created[0].id}`)).json().row;
    expect(row.values).toMatchObject({
      [col.Montant!]: 4.2,
      [col.Statut!]: "a",
      [col.Date!]: { start: "2026-11-02", end: null },
      [col.Qui!]: [await boris.id()],
      [col.Fait!]: true,
    });
    expect((await boris.get(`/api/pages/${created[0].id}/content`)).json().markdown).toBe("Saisie par Boris depuis « Tableau de bord ».");
  });

  it("read a typed date in the order of the person who clicks", async () => {
    const page = await pageWithButton({ steps: [{ type: "add_row", databaseId: db, values: { [col.Nom!]: "Loyer", [col.Date!]: "03/04/2027" } }] });
    const added = async () => {
      const res = await run(boris, { source: { kind: "block", pageId: page, blockId: "btn-1" } });
      expect(res.statusCode, res.body).toBe(200);
      return (await boris.get(`/api/databases/${db}/rows/${res.json().created[0].id}`)).json().row.values[col.Date!].start;
    };
    // The language's order: the month first in English, the day first otherwise; or the one chosen in the account.
    await boris.patch("/api/auth/me", { locale: "en" });
    expect(await added()).toBe("2027-03-04");
    await boris.patch("/api/auth/me", { dateOrder: "dmy" });
    expect(await added()).toBe("2027-04-03");
    await boris.patch("/api/auth/me", { locale: "fr", dateOrder: null });
    expect(await added()).toBe("2027-04-03");
    await boris.patch("/api/auth/me", { dateOrder: "mdy" });
    expect(await added()).toBe("2027-03-04");
  });

  it("change the current row, create a page and call a webhook from a button column", async () => {
    const received: unknown[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push(JSON.parse(body));
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const hook = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    try {
      // The test server is on this machine: an administrator has to allow the local network first.
      expect((await boris.get("/api/buttons/webhook-policy")).json()).toEqual({ privateNetworks: false });
      const blocked = await pageWithButton({ steps: [{ type: "webhook", url: hook }] }, "Bloqué");
      const refused = await run(boris, { source: { kind: "block", pageId: blocked, blockId: "btn-1" } });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().message).toContain("réseau local");
      expect(received).toHaveLength(0);
      expect((await boris.put("/api/admin/settings", { webhookPrivateNetworks: true })).json().settings).toMatchObject({
        webhookPrivateNetworks: true,
        allowGuests: true,
      });
      expect((await boris.get("/api/buttons/webhook-policy")).json()).toEqual({ privateNetworks: true });

      const notes = await boris.createPage(team, "Notes");
      const button = (
        await boris.post(`/api/databases/${db}/properties`, {
          name: "Régler",
          type: "button",
          config: {
            button: {
              label: "Payer",
              steps: [
                { type: "update_row", values: { [col.Statut!]: "Payé", [col.Fait!]: "true" } },
                { type: "create_page", parentId: notes, title: "Reçu {{row.Nom}} ({{row.Montant}} €)", content: "Payé le {{today}}." },
                { type: "webhook", url: hook },
                { type: "webhook", url: hook, body: '{"text": "{{row.Nom}} payé par {{user}}"}' },
                { type: "open", url: "{{created.url}}" },
              ],
            },
          },
        })
      ).json().property;
      const row = (await boris.post(`/api/databases/${db}/rows`, { values: { Nom: 'Facture "EDF"', Montant: 80, Statut: "À payer" } })).json().row;

      const res = await run(boris, { source: { kind: "column", databaseId: db, propertyId: button.id, rowId: row.id } });
      expect(res.statusCode, res.body).toBe(200);
      const { created, open } = res.json();
      expect(created[0].title).toBe('Reçu Facture "EDF" (80 €)');
      expect(open).toBe(`/page/${created[0].id}`);
      expect((await boris.get(`/api/databases/${db}/rows/${row.id}`)).json().row.values).toMatchObject({ [col.Statut!]: "b", [col.Fait!]: true });
      expect((await boris.get(`/api/pages/${created[0].id}`)).json().page.parentId).toBe(notes);

      expect(received[0]).toMatchObject({
        button: "Payer",
        user: { name: "Boris" },
        row: { id: row.id, values: { Nom: 'Facture "EDF"', Montant: "80", Statut: "Payé" } },
        created: [{ id: created[0].id }],
      });
      // Values are escaped inside a JSON body.
      expect(received[1]).toEqual({ text: 'Facture "EDF" payé par Boris' });
    } finally {
      server.close();
    }
  });

  it("send a row's text to a webhook as it is, even with double braces", async () => {
    const received: { url: string; body: unknown }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ url: req.url!, body: JSON.parse(body) });
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      await boris.put("/api/admin/settings", { webhookPrivateNetworks: true });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/{{= prop("Nom")}}`;
      const steps = [{ type: "webhook", url, body: '{"formula": "{{= prop("Nom")}}", "variable": "{{row.Nom}}", "user": "{{user.email}}"}' }];
      const button = (await boris.post(`/api/databases/${db}/properties`, { name: "Envoyer", type: "button", config: { button: { steps } } })).json().property;
      const text = '"{{user.email}}"';
      const row = (await boris.post(`/api/databases/${db}/rows`, { values: { Nom: text } })).json().row;
      const res = await run(boris, { source: { kind: "column", databaseId: db, propertyId: button.id, rowId: row.id } });
      expect(res.statusCode, res.body).toBe(200);
      expect(received).toEqual([{ url: `/${encodeURIComponent(text)}`, body: { formula: text, variable: text, user: ADMIN.email } }]);
    } finally {
      server.close();
    }
  });

  it("put nothing of a related row the clicker can't read into a text or a web request", async () => {
    const received: { url: string; body: string }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ url: req.url!, body });
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const hook = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await boris.put("/api/admin/settings", { webhookPrivateNetworks: true });
      const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
      const clients = (await boris.post("/api/databases", { workspaceId: team, parentId: null, title: "Clients" })).json().database;
      const client = async (title: string) =>
        (await boris.post(`/api/databases/${clients.id}/rows`, { values: { [clients.properties[0].id]: title } })).json().row.id;
      const [seen, hidden, trashed] = [await client("Seen client"), await client("Hidden client"), await client("Trashed client")];
      const rel = (await boris.post(`/api/databases/${db}/properties`, { name: "Client", type: "relation", config: { databaseId: clients.id } })).json()
        .property;
      const other = (await boris.post(`/api/databases/${db}/properties`, { name: "Autre", type: "relation", config: { databaseId: clients.id } })).json()
        .property;
      const steps = [
        { type: "webhook", url: `${hook}/?client={{row.Autre}}` },
        { type: "webhook", url: hook, body: '{"client": "{{row.Client}}", "formula": "{{= prop("Client")}}"}' },
        { type: "add_row", databaseId: db, values: { [col.Nom!]: "Pour {{row.Client}}" }, content: "Client : {{row.Client}}" },
        { type: "create_page", title: "Page {{row.Client}}", content: "Client : {{row.Client}}" },
      ];
      const button = (await boris.post(`/api/databases/${db}/properties`, { name: "Envoyer", type: "button", config: { button: { steps } } })).json().property;
      const row = (
        await boris.post(`/api/databases/${db}/rows`, { values: { [col.Nom!]: "Facture", [rel.id]: [seen, hidden, trashed], [other.id]: [hidden] } })
      ).json().row.id;
      await boris.delete(`/api/pages/${trashed}`);
      await boris.put(`/api/pages/${db}/shares`, { userId: await alice.id(), role: "editor" });
      await boris.put(`/api/pages/${seen}/shares`, { userId: await alice.id(), role: "viewer" });

      const click = async (who: Client) => {
        received.length = 0;
        const res = await run(who, { source: { kind: "column", databaseId: db, propertyId: button.id, rowId: row } });
        expect(res.statusCode, res.body).toBe(200);
        const [added, page] = res.json().created;
        const texts = await Promise.all([added, page].map(async ({ id }) => (await boris.get(`/api/pages/${id}/content`)).json().markdown));
        return {
          client: JSON.parse(received[0]!.body).row.values.Client,
          titles: [added.title, page.title],
          texts,
          all: JSON.stringify([received, res.json(), texts]),
        };
      };
      const hers = await click(alice);
      expect(hers).toMatchObject({ client: seen, titles: [`Pour ${seen}`, `Page ${seen}`], texts: [`Client : ${seen}`, `Client : ${seen}`] });
      for (const text of [hidden, "Hidden client", trashed, "Trashed client"]) expect(hers.all).not.toContain(text);
      // Somebody who can read them all gets them all, those in the trash left out as in the cell itself.
      const his = await click(boris);
      expect(his.client).toBe(`${seen}, ${hidden}`);
      expect(received[0]!.url).toBe(`/?client=${hidden}`);
    } finally {
      server.close();
    }
  });

  it("lose no related row when they write a relation back to its own column", async () => {
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    const clients = (await boris.post("/api/databases", { workspaceId: team, parentId: null, title: "Clients" })).json().database;
    const client = async (title: string) =>
      (await boris.post(`/api/databases/${clients.id}/rows`, { values: { [clients.properties[0].id]: title } })).json().row.id;
    const linked = [await client("Un"), await client("Deux")];
    const rel = (await boris.post(`/api/databases/${db}/properties`, { name: "Client", type: "relation", config: { databaseId: clients.id } })).json().property;
    const steps = [{ type: "update_row", values: { [rel.id]: "{{row.Client}}" } }];
    const button = (await boris.post(`/api/databases/${db}/properties`, { name: "Garder", type: "button", config: { button: { steps } } })).json().property;
    const row = (await boris.post(`/api/databases/${db}/rows`, { values: { [col.Nom!]: "Facture", [rel.id]: linked } })).json().row.id;
    await boris.put(`/api/pages/${db}/shares`, { userId: await alice.id(), role: "editor" });
    const click = async (who: Client) => (await run(who, { source: { kind: "column", databaseId: db, propertyId: button.id, rowId: row } })).statusCode;
    const cell = async () => (await boris.get(`/api/databases/${db}/rows/${row}`)).json().row.values[rel.id];

    // With none of the rows readable the text is empty, which leaves the cell as it is.
    expect(await click(alice)).toBe(200);
    expect(await cell()).toEqual(linked);
    // With one of them only, the step is refused: writing the column takes a role on the related database.
    await boris.put(`/api/pages/${linked[0]}/shares`, { userId: await alice.id(), role: "viewer" });
    expect(await click(alice)).toBe(404);
    expect(await cell()).toEqual(linked);
    await boris.put(`/api/pages/${clients.id}/shares`, { userId: await alice.id(), role: "viewer" });
    expect(await click(alice)).toBe(200);
    expect(await cell()).toEqual(linked);
  });

  it("say which step failed, and run steps with the clicker's rights", async () => {
    const page = await pageWithButton({
      steps: [
        { type: "open", url: "/page/x" },
        { type: "update_row", values: {} },
      ],
    });
    const res = await run(boris, { source: { kind: "block", pageId: page, blockId: "btn-1" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/^Étape 2 : Cette étape modifie la ligne en cours/);

    const adder = await pageWithButton({ steps: [{ type: "add_row", databaseId: db, values: { [col.Nom!]: "Test" } }] }, "Ajouts");
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "viewer" });
    const denied = await run(alice, { source: { kind: "block", pageId: adder, blockId: "btn-1" } });
    expect(denied.statusCode).toBe(404);
    expect(denied.json().message).toMatch(/^Étape 1 : /);
    expect((await boris.post(`/api/databases/${db}/query`, {})).json().total).toBe(0);

    // Someone who can't see the page can't run its buttons.
    const carol = await inviteUser(app, boris, { name: "Carol", email: "carol@example.com", password: "carol-password" });
    expect((await run(carol, { source: { kind: "block", pageId: adder, blockId: "btn-1" } })).statusCode).toBe(404);
    expect((await run(boris, { source: { kind: "block", pageId: adder, blockId: "nope" } })).statusCode).toBe(404);
  });

  it("are published without what they do", async () => {
    const hook = "https://hooks.example.com/secret-123";
    const page = await pageWithButton({ steps: [{ type: "webhook", url: hook }] });
    await boris.post(`/api/databases/${db}/properties`, {
      name: "B",
      type: "button",
      config: { button: { label: "Go", steps: [{ type: "webhook", url: hook }] } },
    });
    await boris.post(`/api/pages/${db}/move`, { parentId: page });
    const link = (await boris.put(`/api/pages/${page}/public-link`, { includeSubpages: true })).json().link;
    const pub = new Client(app);
    const content = (await pub.get(`/api/public/${link.token}/pages/${page}`)).json().page.content;
    expect(content.content[0].attrs.config.label).toBe("Ajouter");
    expect(JSON.stringify(content)).not.toContain("secret-123");
    const database = await pub.get(`/api/public/${link.token}/databases/${db}`);
    expect(database.statusCode).toBe(200);
    expect(database.body).not.toContain("secret-123");
  });

  it("take answers from people without an account through a public form", async () => {
    const notes = await boris.createPage(team, "Notes");
    const page = await pageWithButton({ steps: [{ type: "add_row", databaseId: db, values: { [col.Nom!]: "x" } }] });
    expect((await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1" })).json().message).toBe("Ajoutez d'abord un formulaire au bouton.");

    const config: ButtonConfigInput = {
      label: "Proposer",
      form: { title: "Une idée de sortie ?", fields: [{ id: "f1", label: "Idée", type: "text", required: true }] },
      steps: [
        { type: "add_row", databaseId: db, values: { [col.Nom!]: "{{form.Idée}}", [col.Date!]: "{{today}}", [col.Qui!]: "me" } },
        { type: "create_page", parentId: notes, title: "Ne doit pas être créée" },
      ],
    };
    const form = await pageWithButton(config, "Idées");
    const { link } = (await publishForm(boris, form, config)).json();
    expect(link.url).toBe(`http://localhost:3000/f/${link.token}`);
    expect((await boris.put("/api/buttons/public-link", { pageId: form, blockId: "btn-1" })).json().link.token).toBe(link.token);

    const anon = new Client(app);
    const displayed = (await anon.get(`/api/forms/${link.token}`)).json();
    const { revision } = displayed;
    expect(displayed).toEqual({
      title: "Une idée de sortie ?",
      submitLabel: "Proposer",
      color: "default",
      fields: [{ id: "f1", label: "Idée", type: "text", required: true }],
      revision: expect.any(String),
    });
    expect((await anon.post(`/api/forms/${link.token}`, { now: NOW, revision, form: {} })).statusCode).toBe(400);
    const sent = await anon.post(`/api/forms/${link.token}`, { now: NOW, revision, form: { f1: "Pique-nique" } });
    expect(sent.statusCode, sent.body).toBe(200);
    const rows = (await boris.post(`/api/databases/${db}/query`, {})).json().rows;
    expect(rows).toHaveLength(1);
    // "me" means nobody here: the person column stays empty; only the allowed steps ran.
    expect(rows[0]).toMatchObject({ title: "Pique-nique", createdBy: await boris.id(), values: { [col.Date!]: { start: "2026-11-02" } } });
    expect(rows[0].values[col.Qui!] ?? null).toBeNull();
    expect((await boris.get(`/api/workspaces/${team}/pages`)).json().pages.map((p: { title: string }) => p.title)).not.toContain("Ne doit pas être créée");

    // The internal headers can't be used from outside.
    const spoof = await anon.request("GET", "/api/auth/me", undefined, { "x-nibloft-act-as": await boris.id(), "x-nibloft-internal": "guess" });
    expect(spoof.statusCode).toBe(401);

    // Someone without an account can't choose the server a webhook calls, even with the local network allowed.
    await boris.put("/api/admin/settings", { webhookPrivateNetworks: true });
    const steerConfig: ButtonConfigInput = {
      form: { title: "x", fields: [{ id: "f1", label: "Cible", type: "text", required: true }] },
      steps: [{ type: "webhook", url: "http://{{form.Cible}}/hook" }],
    };
    const steer = await pageWithButton(steerConfig, "Cible");
    const steerLink = (await publishForm(boris, steer, steerConfig)).json().link;
    const steerRevision = (await anon.get(`/api/forms/${steerLink.token}`)).json().revision;
    const steered = await anon.post(`/api/forms/${steerLink.token}`, { now: NOW, revision: steerRevision, form: { f1: "127.0.0.1:1" } });
    expect(steered.statusCode).toBe(400);
    expect(steered.json().error).toBe("bad_url");

    await boris.request("DELETE", "/api/buttons/public-link", { pageId: form, blockId: "btn-1" });
    expect((await anon.get(`/api/forms/${link.token}`)).statusCode).toBe(404);
  });

  it("a public form can ask for a password and stop on a date", async () => {
    const config: ButtonConfigInput = {
      label: "Proposer",
      form: { title: "Idée", fields: [{ id: "f1", label: "Idée", type: "text", required: true }] },
      steps: [{ type: "add_row", databaseId: db, values: { [col.Nom!]: "{{form.Idée}}" } }],
    };
    const form = await pageWithButton(config, "Idées");
    const { link } = (await publishForm(boris, form, config)).json();
    expect(link).toMatchObject({ hasPassword: false, expiresAt: null, expired: false });
    const changed = (await boris.put("/api/buttons/public-link", { pageId: form, blockId: "btn-1", password: "club-1234" })).json().link;
    expect(changed).toMatchObject({ token: link.token, hasPassword: true });

    const anon = new Client(app);
    const locked = await anon.get(`/api/forms/${link.token}`);
    expect(locked.statusCode).toBe(401);
    expect(locked.body).not.toContain("Idée");
    expect((await anon.post(`/api/forms/${link.token}`, { now: NOW, form: { f1: "Sans mot de passe" } })).statusCode).toBe(401);
    const url = `/api/forms/${link.token}/unlock`;
    const unlocked = await anon.post(url, { password: "club-1234" });
    const cookie = unlocked.cookies.find((c) => c.name === "nibloft_unlock")!;
    expect(cookie.path).toBe(`/api/forms/${link.token}`);
    for (let i = 0; i < 9; i++) expect((await anon.post(url, { password: "faux-mot" })).statusCode).toBe(403);
    const fresh = await app.inject({ method: "POST", url, payload: { password: "club-1234" }, remoteAddress: "198.51.100.9" });
    expect(fresh.statusCode).toBe(429);
    const headers = { cookie: `nibloft_unlock=${cookie.value}` };
    const shown = await anon.request("GET", `/api/forms/${link.token}`, undefined, headers);
    expect(shown.statusCode).toBe(200);
    expect((await anon.post(`/api/forms/${link.token}`, { now: NOW, revision: shown.json().revision, form: { f1: "Pique-nique" } }, headers)).statusCode).toBe(
      200,
    );
    expect((await boris.post(`/api/databases/${db}/query`, {})).json().rows.map((r: { title: string }) => r.title)).toEqual(["Pique-nique"]);

    const past = new Date(Date.now() - 1000).toISOString();
    expect((await boris.put("/api/buttons/public-link", { pageId: form, blockId: "btn-1", expiresAt: past })).json().link.expired).toBe(true);
    const gone = await anon.request("GET", `/api/forms/${link.token}`, undefined, headers);
    expect(gone.statusCode).toBe(410);
    expect(gone.json().error).toBe("link_expired");
    expect((await anon.request("POST", `/api/forms/${link.token}`, { now: NOW, form: { f1: "Trop tard" } }, headers)).statusCode).toBe(410);
  });

  it("pauses an edited form until its original publisher reviews it, then rejects answers to older versions", async () => {
    const config: ButtonConfigInput = {
      form: { fields: [{ id: "f1", label: "Lieu", type: "text", required: true }] },
      steps: [{ type: "add_row", databaseId: db, values: { [col.Nom!]: "{{form.Lieu}}" } }],
    };
    const form = await pageWithButton(config);
    const { link } = (await publishForm(boris, form, config)).json();
    const url = `/api/forms/${link.token}`;
    const anon = new Client(app);
    const answer = { now: NOW, revision: (await anon.get(url)).json().revision, form: { f1: "Partage" } };
    const editor = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    expect((await boris.put(`/api/pages/${form}/shares`, { userId: await editor.id(), role: "editor" })).statusCode).toBe(200);
    expect((await editor.get(`/api/databases/${db}`)).statusCode).toBe(404);

    const revised: ButtonConfigInput = { ...config, steps: [{ type: "add_row", databaseId: db, values: { [col.Nom!]: "Lieu : {{form.Lieu}}" } }] };
    await saveButton(editor, form, revised);
    expect((await anon.get(url)).json().error).toBe("form_changed");
    const refused = await anon.post(url, answer);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe("form_changed");
    expect((await boris.post(`/api/databases/${db}/query`)).json().rows).toEqual([]);
    expect((await boris.get(`/api/buttons/public-link?pageId=${form}&blockId=btn-1`)).json().link).toMatchObject({ stale: true, canRepublish: true });
    expect((await editor.put("/api/buttons/public-link", { pageId: form, blockId: "btn-1", expiresAt: null })).json().link.stale).toBe(true);
    expect((await publishForm(editor, form, revised)).statusCode).toBe(403);
    expect((await publishForm(boris, form, config)).json().error).toBe("form_review_required");

    expect((await publishForm(boris, form, revised)).json().link).toMatchObject({ token: link.token, stale: false });
    const shown = (await anon.get(url)).json();
    expect(shown.revision).not.toBe(answer.revision);
    expect((await anon.post(url, answer)).json().error).toBe("form_changed");
    expect((await anon.post(url, { ...answer, revision: shown.revision })).json()).toEqual({ ok: true });
    expect((await boris.post(`/api/databases/${db}/query`)).json().rows.map((r: { title: string }) => r.title)).toEqual(["Lieu : Partage"]);

    await saveButton(boris, form, { ...revised, form: { fields: [{ id: "f2", label: "Lieu", type: "text" }] } });
    expect((await anon.get(url)).json().error).toBe("form_changed");
  });

  it("keeps links with no confirmed configuration closed until their author republishes", async () => {
    const config: ButtonConfigInput = { form: { fields: [{ id: "f1", label: "Lieu", type: "text" }] } };
    const form = await pageWithButton(config);
    const { link } = (await publishForm(boris, form, config)).json();
    app.db.update(publicForms).set({ configHash: null }).where(eq(publicForms.token, link.token)).run();
    const anon = new Client(app);
    expect((await anon.get(`/api/forms/${link.token}`)).statusCode).toBe(409);
    expect((await anon.post(`/api/forms/${link.token}`, { now: NOW })).statusCode).toBe(409);
    expect((await publishForm(boris, form, config)).json().link).toMatchObject({ token: link.token, stale: false });
    expect((await anon.get(`/api/forms/${link.token}`)).statusCode).toBe(200);
  });

  it.each(["disabled", "page access downgraded", "second target access downgraded"])(
    "blocks a form with its publisher %s before writing any rows",
    async (loss) => {
      const author = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
      const authorId = await author.id();
      const other = (await boris.post("/api/databases", { workspaceId: team, parentId: null, title: "Suggestions" })).json().database.id;
      const config: ButtonConfigInput = {
        form: { fields: [{ id: "f1", label: "Lieu", type: "text" }] },
        steps: [
          { type: "add_row", databaseId: db },
          { type: "add_row", databaseId: other },
        ],
      };
      const form = await pageWithButton(config);
      for (const id of [form, db, other]) {
        expect((await boris.put(`/api/pages/${id}/shares`, { userId: authorId, role: "editor" })).statusCode).toBe(200);
      }
      const published = await publishForm(author, form, config);
      expect(published.statusCode, published.body).toBe(200);
      const url = `/api/forms/${published.json().link.token}`;
      const anon = new Client(app);
      const shown = await anon.get(url);
      expect(shown.statusCode).toBe(200);

      if (loss === "disabled") {
        expect((await boris.patch(`/api/admin/users/${authorId}`, { disabled: true })).statusCode).toBe(200);
      } else {
        const pageId = loss === "page access downgraded" ? form : other;
        expect((await boris.put(`/api/pages/${pageId}/shares`, { userId: authorId, role: "viewer" })).statusCode).toBe(200);
      }
      expect((await anon.get(url)).statusCode).toBe(404);
      expect((await anon.post(url, { now: NOW, revision: shown.json().revision })).statusCode).toBe(404);
      expect((await boris.post(`/api/databases/${db}/query`)).json().rows).toEqual([]);
      expect((await boris.post(`/api/databases/${other}/query`)).json().rows).toEqual([]);
    },
  );

  it("accepts public answers equally whether or not a person field names an account", async () => {
    const config: ButtonConfigInput = {
      form: { fields: [{ id: "f1", label: "Qui", type: "person", required: true }] },
      steps: [{ type: "add_row", databaseId: db, values: { [col.Qui!]: "{{form.Qui}}" } }],
    };
    const form = await pageWithButton(config);
    const { link } = (await publishForm(boris, form, config)).json();
    const url = `/api/forms/${link.token}`;
    const anon = new Client(app);
    const { revision } = (await anon.get(url)).json();
    for (const email of [ADMIN.email, "unknown@example.com"]) {
      const answer = await anon.post(url, { now: NOW, revision, form: { f1: email } });
      expect(answer.statusCode).toBe(200);
      expect(answer.json()).toEqual({ ok: true });
    }
    const rows = (await boris.post(`/api/databases/${db}/query`)).json().rows;
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.values[col.Qui!] ?? null).toBeNull();
  });
});

describe("the formulas of a button's steps", () => {
  const rowsOf = async () => (await boris.get(`/api/databases/${db}`)).json().database.rows as { id: string; title: string; values: Record<string, unknown> }[];
  const addRow = async (values: Record<string, unknown>) => (await boris.post(`/api/databases/${db}/rows`, { values })).json().row.id as string;
  const addColumn = async (name: string, type: string, config: object) =>
    (col[name] = (await boris.post(`/api/databases/${db}/properties`, { name, type, config })).json().property.id as string);
  /** A button column, pressed in `rowId`. */
  const press = async (rowId: string, steps: unknown[]) => {
    const propertyId = await addColumn("Bouton", "button", { button: { label: "Aller", steps } });
    return run(boris, { source: { kind: "column", databaseId: db, propertyId, rowId } });
  };
  const before = { ...RUN_FORMULA_WORK };
  afterEach(() => void Object.assign(RUN_FORMULA_WORK, before));

  it("read what the steps before them changed", async () => {
    const id = await addRow({ [col.Nom!]: "A", [col.Montant!]: 1 });
    const more = { type: "update_row", values: { [col.Montant!]: '{{= prop("Montant") + 1}}' } };
    const res = await press(id, [more, more, { type: "add_row", databaseId: db, values: { [col.Nom!]: 'Reste {{= prop("Montant") * 10}} {{= prop("Montant") + 1}}' } }]);
    expect(res.statusCode, res.body).toBe(200);
    const rows = await rowsOf();
    expect(rows.find((r) => r.id === id)!.values[col.Montant!]).toBe(3);
    expect(rows.map((r) => r.title)).toContain("Reste 30 4");
  });

  it("are refused together before anything is written when they take too long", async () => {
    const id = await addRow({ [col.Nom!]: "A", [col.Montant!]: 1 });
    const steps = [
      { type: "add_row", databaseId: db, values: { [col.Nom!]: "Ajoutée" } },
      { type: "update_row", values: { [col.Montant!]: '{{= prop("Montant") + 1}}' } },
    ];
    RUN_FORMULA_WORK.before = 400;
    const refused = await press(id, steps);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "formulas_too_costly", message: expect.stringMatching(/^Les formules de ces étapes sont trop longues/) });
    expect((await rowsOf()).map((r) => [r.title, r.values[col.Montant!]])).toEqual([["A", 1]]);

    RUN_FORMULA_WORK.before = 2000;
    expect((await press(id, steps)).statusCode).toBe(200);
    expect((await rowsOf()).map((r) => [r.title, r.values[col.Montant!]]).sort()).toEqual([["A", 2], ["Ajoutée", null]]);
  });

  it("count for each step, whatever they share, and with the cells of the pages they read", async () => {
    await addColumn("Double", "formula", { expression: 'prop("Montant") * 2' });
    const peer = await addColumn("Liens", "relation", { databaseId: db });
    const linked = [];
    for (let i = 0; i < 10; i++) linked.push(await addRow({ [col.Nom!]: `L${i}`, [col.Montant!]: i }));
    const id = await addRow({ [col.Nom!]: "A", [peer]: linked });
    const step = { type: "update_row", values: { [col.Montant!]: '{{= prop("Liens").map(current.prop("Double")).sum()}}' } };
    // Ten linked cells of 500 units and more, and the expression.
    RUN_FORMULA_WORK.before = 5_000;
    expect((await press(id, [step])).json().error).toBe("formulas_too_costly");
    RUN_FORMULA_WORK.before = 12_000;
    const res = await press(id, [step]);
    expect(res.statusCode, res.body).toBe(200);
    expect((await rowsOf()).find((r) => r.id === id)!.values[col.Montant!]).toBe(90);
    expect((await press(id, [step, step])).json().error).toBe("formulas_too_costly");
    // A step that doesn't read them has no part in it.
    const other = { type: "update_row", values: { [col.Montant!]: '{{= prop("Nom").length()}}' } };
    expect((await press(id, [step, other, other])).statusCode).toBe(200);
  });

  it("count the days that several cells look up once", async () => {
    await addColumn("Jours", "formula", { expression: 'dateBetween(prop("Date"), now(), "days")' });
    const peer = await addColumn("Liens", "relation", { databaseId: db });
    const linkedTo = async (date: (i: number) => string) => {
      const linked = [];
      for (let i = 0; i < 10; i++) linked.push(await addRow({ [col.Nom!]: `L${i}`, [col.Date!]: { start: date(i) } }));
      return addRow({ [col.Nom!]: "A", [peer]: linked });
    };
    const step = { type: "update_row", values: { [col.Montant!]: '{{= prop("Liens").map(current.prop("Jours")).sum()}}' } };
    const [same, apart] = [await linkedTo(() => "2020-05-05"), await linkedTo((i) => `20${10 + i}-05-05`)];
    // Two lookups of 10,000 units, or eleven, with what the steps take besides.
    RUN_FORMULA_WORK.before = 100_000;
    expect((await press(same, [step, step])).statusCode).toBe(200);
    expect((await press(apart, [step])).json().error).toBe("formulas_too_costly");
  });

  describe("over many linked pages", { timeout: 120_000 }, () => {
    let peer: string;
    /** Links a new row to that many pages, spread over three years. */
    const linkedRow = async (count: number) => {
      const at = new Date();
      const linked = Array.from({ length: count }, () => randomUUID());
      const row = (i: number, id: string) => ({ id, workspaceId: team, parentId: db, kind: "row" as const, position: i, createdAt: at, updatedAt: at });
      app.db.transaction((tx) => {
        for (const [i, id] of linked.entries()) {
          const props = { [col.Date!]: { start: new Date(Date.UTC(2025, 5, 1 + ((i * 37) % 1000))).toISOString().slice(0, 10) }, [col.Montant!]: i % 80, [col.Fait!]: i % 3 === 0 };
          tx.insert(pages).values({ ...row(i, id), title: `Tâche ${i}`, props }).run();
        }
      });
      const id = randomUUID();
      app.db.insert(pages).values({ ...row(count, id), title: "A", props: { [peer]: linked } }).run();
      return id;
    };
    const update = (expression: string) => ({ type: "update_row", values: { [col.Montant!]: `{{= ${expression}}}` } });
    beforeEach(async () => {
      peer = await addColumn("Liens", "relation", { databaseId: db });
      await addColumn("En retard", "formula", { expression: 'and(prop("Date") < now(), not(prop("Fait")))' });
      await addColumn("Reste", "formula", { expression: 'dateBetween(prop("Date"), now(), "days")' });
      await addColumn("Total", "formula", { expression: 'prop("Montant") * 1.2' });
      await addColumn("Libellé", "formula", { expression: 'prop("Nom") + " (" + formatDate(prop("Date"), "DD MMMM YYYY") + ")"' });
    });
    const everyday = [
      'prop("Liens").filter(current.prop("En retard")).length()',
      'prop("Liens").map(current.prop("Reste")).sum()',
      'prop("Liens").map(current.prop("Total")).sum()',
      'prop("Liens").map(current.prop("Libellé")).join(", ").length()',
    ];

    it("work for twenty steps with everyday formulas, and read the pages once for each", async () => {
      const id = await linkedRow(2_000);
      const twenty = (expression: (i: number) => string) => Array.from({ length: 20 }, (_, i) => update(expression(i)));
      for (const expression of everyday) {
        const res = await press(id, twenty(() => expression));
        expect(res.statusCode, `${expression} ${res.body}`).toBe(200);
      }
      const prepare = vi.spyOn(app.db.$client, "prepare");
      const res = await press(id, twenty((i) => `${everyday[i % 4]} + ${i}`));
      const loads = prepare.mock.calls.filter(([sql]) => /"props".* from "pages" where \(\+?"pages"\."parent_id" = \?/.test(sql));
      prepare.mockRestore();
      expect(res.statusCode, res.body).toBe(200);
      // Each step reads them for its formulas, and again for the row it answers with. The check of all steps is the first one's.
      expect(loads).toHaveLength(40);
      expect((await rowsOf()).find((r) => r.id === id)!.values[col.Montant!]).toBeGreaterThan(0);
    });

    it("work for a step over 5,000 of them", async () => {
      const id = await linkedRow(5_000);
      for (const expression of everyday) {
        const res = await press(id, [update(expression)]);
        expect(res.statusCode, `${expression} ${res.body}`).toBe(200);
      }
    });

    it("are refused before anything is written if the pages have costly ones", async () => {
      await addColumn("Lourde", "formula", { expression: 'split(padStart("", 1100, "ab,"), ",").map(split(padStart("", 1100, "ab,"), ",").length()).sum()' });
      const id = await linkedRow(200);
      const before = await app.db.$count(pages);
      const add = { type: "add_row", databaseId: db, values: { [col.Nom!]: "Ajoutée" } };
      const costly = update('prop("Liens").map(current.prop("Lourde")).sum()');
      for (const steps of [[add, costly], [add, ...Array.from({ length: 19 }, () => costly)]])
        expect((await press(id, steps)).json()).toMatchObject({ error: "formulas_too_costly", message: expect.stringMatching(/^Les formules de ces étapes/) });
      expect(await app.db.$count(pages)).toBe(before);
    });
  });

  it("stop a step whose formulas read much more than before", async () => {
    const id = await addRow({ [col.Nom!]: "A", [col.Montant!]: 1 });
    RUN_FORMULA_WORK.during = 400;
    const again = { type: "update_row", values: { [col.Montant!]: '{{= prop("Montant") + 1}}' } };
    // The first step has its value from the check.
    expect((await press(id, [again])).statusCode).toBe(200);
    const res = await press(id, [again, again]);
    expect(res.json()).toMatchObject({ error: "formulas_too_costly", message: expect.stringMatching(/^Étape 2/) });
  });

  it("don't stop a button for an error in a formula before its step runs", async () => {
    const id = await addRow({ [col.Nom!]: "A" });
    const res = await press(id, [
      { type: "add_row", databaseId: db, values: { [col.Nom!]: "Ajoutée" } },
      { type: "open", url: "{{= 1 / 0}}" },
    ]);
    expect(res.json()).toMatchObject({ error: "bad_formula", message: expect.stringMatching(/^Étape 2/) });
    expect((await rowsOf()).map((r) => r.title).sort()).toEqual(["A", "Ajoutée"]);
  });
});
