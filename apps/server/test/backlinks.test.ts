import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
});

const setContent = (pageId: string, content: unknown[]) =>
  app.db
    .update(pages)
    .set({ contentJson: { type: "doc", content } })
    .where(eq(pages.id, pageId))
    .run();
const text = (t: string) => ({ type: "text", text: t });
const reference = (type: "pageLink" | "pageMention", pageId: string, title: string) => ({ type, attrs: { pageId, title } });
const backlinks = async (c: Client, id: string) => (await c.get(`/api/pages/${id}/backlinks`)).json().pages as { id: string; title: string; excerpt: string }[];

describe("backlinks", () => {
  it("lists the pages that link to or mention a page, with the text around", async () => {
    const ws = await boris.personalWorkspace();
    const target = await boris.createPage(ws, "Voiture");
    const mention = await boris.createPage(ws, "Budget");
    const link = await boris.createPage(ws, "Garage");
    const textLink = await boris.createPage(ws, "Notes");
    const embed = await boris.createPage(ws, "Tableau");
    const unrelated = await boris.createPage(ws, "Autre");

    setContent(mention, [
      { type: "heading", attrs: { level: 1 }, content: [text("Dépenses")] },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [text("Assurance de la "), { type: "pageLink", attrs: { pageId: target, title: "Voiture" } }, text(" : 600 €")] },
            ],
          },
        ],
      },
    ]);
    setContent(link, [{ type: "pageLink", attrs: { pageId: target, title: "Voiture" } }]);
    setContent(textLink, [
      { type: "paragraph", content: [{ type: "text", text: "voir la fiche", marks: [{ type: "link", attrs: { href: `/page/${target}` } }] }] },
    ]);
    // An id that appears without a link (a database embed, plain text) doesn't count.
    setContent(embed, [{ type: "databaseBlock", attrs: { pageId: target } }]);
    setContent(unrelated, [{ type: "paragraph", content: [text(`id ${target}`)] }]);

    const list = await backlinks(boris, target);
    expect(list.map((p) => p.title).sort()).toEqual(["Budget", "Garage", "Notes"]);
    expect(list.find((p) => p.title === "Budget")!.excerpt).toBe("Assurance de la Voiture : 600 €");
    expect(list.find((p) => p.title === "Notes")!.excerpt).toBe("voir la fiche");

    // Trashed pages drop out.
    await boris.delete(`/api/pages/${link}`);
    expect((await backlinks(boris, target)).map((p) => p.title).sort()).toEqual(["Budget", "Notes"]);
  });

  it("only shows pages the reader can open", async () => {
    const ws = await boris.personalWorkspace();
    const target = await boris.createPage(ws, "Projet");
    const secret = await boris.createPage(ws, "Journal");
    setContent(secret, [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: target, title: "Projet" } }] }]);
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    await boris.put(`/api/pages/${target}/shares`, { userId: await alice.id(), role: "viewer" });
    expect(await backlinks(alice, target)).toEqual([]);
    expect((await backlinks(boris, target)).map((p) => p.title)).toEqual(["Journal"]);
    expect((await alice.get(`/api/pages/${secret}/backlinks`)).statusCode).toBe(404);
  });

  it.each([
    { reader: "owner", expected: "Read Project with Field notes" },
    { reader: "member", expected: "Read Project with" },
    { reader: "guest", expected: "Read Project with" },
    { reader: "shared reader", expected: "Read Project with Field notes" },
  ])("renders the mention for the $reader according to page access", async ({ reader, expected }) => {
    const privateSpace = await boris.personalWorkspace();
    const team = (await boris.post("/api/workspaces", { name: "Project team" })).json().workspace.id;
    const target = await boris.createPage(team, "Project");
    const source = await boris.createPage(team, "Guide", target);
    const notes = await boris.createPage(privateSpace, "Field notes");
    setContent(source, [{
      type: "paragraph",
      content: [text("Read "), reference("pageLink", target, "Project"), text(" with "), reference("pageMention", notes, "Field notes")],
    }]);

    let client = boris;
    if (reader === "guest") {
      const invite = await boris.post(`/api/pages/${target}/guests`, { email: "guest@example.com", role: "viewer" });
      expect(invite.statusCode, invite.body).toBe(200);
      const token = invite.json().url.split("/invite/")[1];
      client = new Client(app);
      const accepted = await client.post(`/api/invitations/${token}/accept`, {
        name: "Guest", email: "guest@example.com", password: "guest-password",
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json().user.role).toBe("guest");
    } else if (reader !== "owner") {
      client = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
      const userId = await client.id();
      expect((await boris.put(`/api/workspaces/${team}/members`, { userId, role: "viewer" })).statusCode).toBe(200);
      if (reader === "shared reader") expect((await boris.put(`/api/pages/${notes}/shares`, { userId, role: "viewer" })).statusCode).toBe(200);
    }
    expect(await backlinks(client, target)).toEqual([expect.objectContaining({ id: source, excerpt: expected })]);
  });

  it("omits trashed pages, including mentions of live pages underneath them, even for the owner", async () => {
    const ws = await boris.personalWorkspace();
    const target = await boris.createPage(ws, "Project");
    const source = await boris.createPage(ws, "Guide");
    const folder = await boris.createPage(ws, "Archive");
    const child = await boris.createPage(ws, "Old notes", folder);
    setContent(source, [{
      type: "paragraph",
      content: [
        text("Read "), reference("pageLink", target, "Project"), text(" with "),
        reference("pageMention", folder, "Archive"), text(" "), reference("pageMention", child, "Old notes"),
      ],
    }]);

    expect((await boris.delete(`/api/pages/${folder}`)).statusCode).toBe(200);
    expect(await backlinks(boris, target)).toEqual([expect.objectContaining({ id: source, excerpt: "Read Project with" })]);
  });

  it("keeps the readable references in a paragraph with several mentions", async () => {
    const ws = await boris.personalWorkspace();
    const target = await boris.createPage(ws, "Project");
    const source = await boris.createPage(ws, "Guide", target);
    const visible = await boris.createPage(ws, "Checklist", target);
    const hidden = await boris.createPage(ws, "Field notes");
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    expect((await boris.put(`/api/pages/${target}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    setContent(source, [{
      type: "paragraph",
      content: [
        text("Open "), reference("pageMention", target, "Project"), text(" and "), reference("pageMention", visible, "Checklist"),
        text(" before "), reference("pageLink", hidden, "Field notes"), text(" starting."),
      ],
    }]);
    expect(await backlinks(alice, target)).toEqual([expect.objectContaining({ id: source, excerpt: "Open Project and Checklist before starting." })]);
  });

  it("keeps adjacent words separate and preserves references without a page ID", async () => {
    const ws = await boris.personalWorkspace();
    const source = await boris.createPage(ws, "Guide");
    const target = await boris.createPage(ws, "Project", source);
    const hidden = await boris.createPage(ws, "Field notes");
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    expect((await boris.put(`/api/pages/${source}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    setContent(source, [{
      type: "paragraph",
      content: [text("See"), reference("pageLink", hidden, "Field notes"), text("now "),
        reference("pageLink", target, "Project"), text(" and "), { type: "pageMention", attrs: { title: "Local label" } }],
    }]);
    expect(await backlinks(alice, target)).toEqual([expect.objectContaining({ id: source, excerpt: "See now Project and Local label" })]);
  });

  it("links a new subpage from its parent, unless the caller places the link itself", async () => {
    const ws = await boris.personalWorkspace();
    const parent = await boris.createPage(ws, "Maison");
    // The line people type on stays last.
    await boris.put(`/api/pages/${parent}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [text("Intro")] }, { type: "paragraph" }] } });
    const child = await boris.createPage(ws, "Travaux", parent);
    const doc = (await boris.get(`/api/pages/${parent}/content`)).json().content;
    expect(doc.content).toEqual([
      { type: "paragraph", content: [text("Intro")] },
      { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: child, title: "Travaux" } }] },
      { type: "paragraph" },
    ]);
    expect((await backlinks(boris, child)).map((p) => p.title)).toEqual(["Maison"]);

    const res = await boris.post("/api/pages", { workspaceId: ws, parentId: parent, title: "Placée", linkInParent: false });
    const placed = res.json().page.id;
    expect(await backlinks(boris, placed)).toEqual([]);
  });
});
