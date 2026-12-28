import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { backlinkExcerpt, documentLinksTo, documentPageReferenceIds, type Backlink } from "@nibloft/shared";
import { withTokenScope } from "../src/api-tokens.js";
import { listBacklinks } from "../src/backlinks.js";
import type { ProseMirrorNode } from "../src/collab.js";
import { openDb, type Db } from "../src/db/index.js";
import { pagePermissions, pages, users, workspaceMembers, workspaces } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { toSummary } from "../src/pages.js";
import { readablePageTitles } from "../src/permissions.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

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

/** Backlinks as they were found before the links index: by searching the content of every page. */
function backlinksFromEverything(db: Db, userId: string, pageId: string): Backlink[] {
  const matched = db
    .select()
    .from(pages)
    .where(and(ne(pages.id, pageId), isNull(pages.deletedAt), sql`instr(${pages.contentJson}, ${pageId}) > 0`))
    .orderBy(sql`${pages.updatedAt} desc`)
    .all()
    .flatMap((p) => {
      const content = p.contentJson as ProseMirrorNode | null;
      return content && documentLinksTo(content, pageId) ? [{ p, content }] : [];
    });
  const ids = new Set<string>();
  for (const { p, content } of matched) {
    ids.add(p.id);
    if (p.kind === "block" && p.parentId) ids.add(p.parentId);
    documentPageReferenceIds(content, ids);
  }
  const titles = readablePageTitles(db, userId, ids);
  const result: Backlink[] = [];
  const seen = new Set<string>();
  for (const { p, content } of matched) {
    if (!titles.has(p.id)) continue;
    const shown = p.kind === "block" && p.parentId ? db.select().from(pages).where(eq(pages.id, p.parentId)).get() : p;
    if (!shown || shown.kind === "block" || shown.id === pageId || seen.has(shown.id) || !titles.has(shown.id)) continue;
    seen.add(shown.id);
    result.push({ ...toSummary(shown), excerpt: backlinkExcerpt(content, pageId, (id) => titles.get(id)) ?? "" });
  }
  return result;
}

describe("backlinks from the links index", () => {
  it.each([1, 2, 3, 4])("are those found by searching every page, for every reader, indexed or not, on generated corpus %i", (seed) => {
    let s = seed;
    const random = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const db = openDb(":memory:");
    const spaces = ["team", "clients", "closed"];
    for (const id of spaces) db.insert(workspaces).values({ id, name: id, kind: "shared" }).run();
    for (const [id, role] of [["owner", "admin"], ["member", "member"], ["guest", "guest"]] as const)
      db.insert(users).values({ id, name: id, email: `${id}@example.test`, passwordHash: "fixture", role }).run();
    for (const workspaceId of spaces) db.insert(workspaceMembers).values({ workspaceId, userId: "owner", role: "owner" }).run();
    db.insert(workspaceMembers).values({ workspaceId: "team", userId: "member", role: "viewer" }).run();

    // Ids of today, and short ones where one begins like another ("p1", "p12").
    const ids = Array.from({ length: 70 }, (_, i) => (i % 2 ? `p${i}` : `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`));
    const link = (id: string): ProseMirrorNode =>
      pick<() => ProseMirrorNode>([
        () => reference("pageLink", id, "Linked"),
        () => reference("pageMention", id, "Mentioned"),
        () => ({ type: "text", text: "a link", marks: [{ type: "link", attrs: { href: `${pick(["", "https://notes.example"])}/page/${id}${pick(["", "?view=1", "#part", "/"])}` } }] }),
        () => text(`only the id ${id}`),
        () => ({ type: "databaseBlock", attrs: { pageId: id } }),
      ])();
    const body = (): ProseMirrorNode => ({
      type: "doc",
      content: Array.from({ length: Math.floor(random() * 4) }, () => ({ type: "paragraph", content: [text("See "), link(pick(ids)), text(" and "), link(pick(ids))] })),
    });
    ids.forEach((id, i) => {
      const parentId = i && random() < 0.6 ? pick(ids.slice(0, i)) : null;
      db.insert(pages)
        .values({
          id,
          parentId,
          workspaceId: (parentId && db.select({ id: pages.workspaceId }).from(pages).where(eq(pages.id, parentId)).get()?.id) || pick(spaces),
          kind: pick(["page", "page", "page", "database", "row", "block"] as const),
          title: `Page ${i}`,
          // Many equal times: the order they were made in decides.
          updatedAt: new Date(1_750_000_000_000 + Math.floor(random() * 5)),
          deletedAt: random() < 0.1 ? new Date() : null,
        })
        .run();
    });
    const save = (id: string) => db.update(pages).set({ contentJson: body() }).where(eq(pages.id, id)).run();
    for (const id of ids) save(id);
    for (const userId of ["member", "guest"])
      for (let i = 0; i < 4; i++) db.insert(pagePermissions).values({ pageId: pick(ids), userId, role: "viewer" }).onConflictDoNothing().run();

    const found = { owner: 0, member: 0, guest: 0, token: 0 };
    const compare = (when: string) => {
      for (const who of ["owner", "member", "guest", "token"] as const)
        withTokenScope(who === "token" ? { tokenId: "t", name: "t", workspaceIds: ["team"], readOnly: true } : null, () => {
          const userId = who === "token" ? "owner" : who;
          for (const id of ids) {
            const list = listBacklinks(db, userId, id);
            expect(list, `${who}, ${id}, ${when}`).toEqual(backlinksFromEverything(db, userId, id));
            found[who] += list.length;
          }
        });
    };
    const index = libraryLinkIndexer(db);
    const waiting = () => db.$client.prepare("SELECT count(*) FROM mobile_library_link_work").pluck().get();
    compare("nothing indexed yet, as after an upgrade");
    index(30, Infinity);
    compare("half indexed");
    index(1000, Infinity);
    expect(waiting()).toBe(0);
    compare("all indexed");
    for (let i = 0; i < 20; i++) save(pick(ids));
    for (let i = 0; i < 5; i++) db.update(pages).set({ deletedAt: pick([null, new Date()]) }).where(eq(pages.id, pick(ids))).run();
    for (const id of ids.slice(40, 45)) db.update(pages).set({ parentId: pick(ids.slice(0, 40)) }).where(eq(pages.id, id)).run();
    db.delete(pages).where(eq(pages.id, ids[69]!)).run();
    expect(waiting()).not.toBe(0);
    compare("edited, moved, trashed and deleted a moment ago");
    index(1000, Infinity);
    compare("indexed again");
    for (const [who, n] of Object.entries(found)) expect(n, who).toBeGreaterThan(5);
    db.$client.close();
  });

  it("don't read the pages that have no link to the page", () => {
    const db = openDb(":memory:");
    db.insert(workspaces).values({ id: "w", name: "w", kind: "shared" }).run();
    const prepare = vi.spyOn(db.$client, "prepare");
    listBacklinks(db, "u", "p");
    const source = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes("mobile_library_links"))!;
    prepare.mockRestore();
    const plan = db.$client.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...source.match(/\?/g)!.map(() => "p")) as { detail: string }[];
    expect(plan[0]!.detail).toBe("SEARCH pages USING INDEX sqlite_autoindex_pages_1 (id=?)");
    expect(plan.map((r) => r.detail)).toContain("SEARCH mobile_library_links USING INDEX mobile_library_link_target (target_id=?)");
    db.$client.close();
  });
});
