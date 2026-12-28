import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { pageMentions, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let eve: Client;
let sent: { endpoint: string; payload: string }[];
let mail: { text: string; html: string }[];
let ws: string;
let page: string;
let aliceId: string;
let eveId: string;

beforeEach(async () => {
  sent = [];
  mail = [];
  app = await makeApp(undefined, {}, {
    pushSender: async (sub, payload) => void sent.push({ endpoint: sub.endpoint, payload }),
    mailSender: async (message) => void mail.push(message),
  });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
  eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
  aliceId = await alice.id();
  eveId = await eve.id();
  ws = await boris.personalWorkspace();
  page = await boris.createPage(ws, "Budget");
  await boris.put(`/api/pages/${page}/shares`, { userId: aliceId, role: "viewer" });
  await alice.post("/api/reminders/push-subscriptions", { endpoint: "https://push.example.com/alice", keys: { p256dh: "k", auth: "a" } });
});

const mention = (id: string, userId: string, name: string) => ({ type: "userMention", attrs: { id, userId, name } });
const write = (...inline: unknown[]) =>
  boris.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Voir avec " }, ...inline] }] } });
const settle = () => new Promise((r) => setTimeout(r, 20));
const smtp = { provider: "smtp", from: "nibloft@example.com", smtp: { host: "smtp.example.com", port: 587, security: "starttls" } };

describe("mentions of people in pages", () => {
  it("checks page references for the notification recipient, including old notifications and revoked access", async () => {
    expect((await boris.put("/api/admin/mail", smtp)).statusCode).toBe(200);
    const hidden = await boris.createPage(ws, "Field notes");
    const link = { type: "pageLink", attrs: { pageId: hidden, title: "Field notes" } };
    const gap = { type: "text", text: " " };
    const notifications = async () => (await alice.get("/api/comments/notifications")).json().notifications;
    expect((await write(mention("new-mention", aliceId, "Alice"), gap, link)).statusCode).toBe(200);
    await settle();
    await app.mailer.idle();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.payload)).toMatchObject({ body: "Voir avec @Alice" });
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).toContain("Voir avec @Alice");
    expect(`${mail[0]!.text} ${mail[0]!.html}`).not.toContain("Field notes");
    expect(await notifications()).toEqual([expect.objectContaining({ excerpt: "Voir avec @Alice" })]);

    // As a version before the source of excerpts wrote it, when links held the titles of their pages.
    const stored = app.db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, page)).get()!;
    app.db.update(pages)
      .set({ contentJson: JSON.parse(JSON.stringify(stored.json).replace(`"pageId":"${hidden}"`, `"pageId":"${hidden}","title":"Field notes"`)) })
      .where(eq(pages.id, page))
      .run();
    app.db.update(pageMentions)
      .set({ excerptSource: null, excerpt: "Voir avec @Alice Field notes" })
      .where(eq(pageMentions.mentionId, "new-mention"))
      .run();
    expect(await notifications()).toEqual([expect.objectContaining({ excerpt: "Voir avec @Alice" })]);
    expect((await boris.put(`/api/pages/${hidden}/shares`, { userId: aliceId, role: "viewer" })).statusCode).toBe(200);
    expect(await notifications()).toEqual([expect.objectContaining({ excerpt: "Voir avec @Alice Field notes" })]);
    expect((await write(mention("second-mention", aliceId, "Alice"), gap, link)).statusCode).toBe(200);
    await settle();
    expect(JSON.parse(sent[1]!.payload)).toMatchObject({ body: "Voir avec @Alice Field notes" });

    expect((await boris.delete(`/api/pages/${hidden}/shares/${aliceId}`)).statusCode).toBe(200);
    const excerpts = (await notifications()).map((n: { excerpt: string }) => n.excerpt);
    expect(excerpts.sort()).toEqual(["Voir avec @Alice", "Voir avec @Alice"]);
  });

  it("tells the people mentioned once, if they can read the page", async () => {
    expect((await boris.put("/api/admin/mail", smtp)).statusCode).toBe(200);
    await eve.post("/api/reminders/push-subscriptions", { endpoint: "https://push.example.com/eve", keys: { p256dh: "k", auth: "a" } });
    expect((await write(mention("m1", aliceId, "Alice"), { type: "text", text: " et " }, mention("m2", eveId, "Eve"))).statusCode).toBe(200);
    await settle();
    await app.mailer.idle();
    const list = (await alice.get("/api/comments/notifications")).json().notifications;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "page_mention", pageId: page, threadId: null, actorName: "Boris", excerpt: "Voir avec @Alice et @Eve", read: false });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.endpoint).toBe("https://push.example.com/alice");
    expect(mail).toHaveLength(1);
    expect(app.db.select().from(pageMentions).where(eq(pageMentions.userId, eveId)).all()).toEqual([]);
    expect(JSON.parse(sent[0]!.payload)).toMatchObject({ title: "Boris mentioned you in Budget", url: `/page/${page}` });
    // Eve can't read the page.
    expect((await eve.get("/api/comments/notifications")).json().notifications).toEqual([]);

    // The same mention saved again tells nobody; a new one does.
    await write(mention("m1", aliceId, "Alice"));
    await write(mention("m1", aliceId, "Alice"), mention("m3", aliceId, "Alice"));
    await settle();
    expect((await alice.get("/api/comments/notifications")).json().notifications).toHaveLength(2);

    await alice.post("/api/comments/notifications/read", {});
    expect((await alice.get("/api/comments/notifications")).json().notifications.every((n: { read: boolean }) => n.read)).toBe(true);
  });

  it("hides a stored notification when the reader loses access to its source page", async () => {
    expect((await write(mention("revoked-source", aliceId, "Alice"))).statusCode).toBe(200);
    expect(app.db.select().from(pageMentions).where(eq(pageMentions.userId, aliceId)).all()).toHaveLength(1);
    expect((await boris.delete(`/api/pages/${page}/shares/${aliceId}`)).statusCode).toBe(200);
    expect(app.db.select().from(pageMentions).where(eq(pageMentions.userId, aliceId)).all()).toHaveLength(1);
    expect((await alice.get("/api/comments/notifications")).json().notifications).toEqual([]);
  });

  it("preserves a plain legacy excerpt when its paragraph changes", async () => {
    expect((await write(mention("legacy", aliceId, "Alice"))).statusCode).toBe(200);
    app.db.update(pageMentions).set({ excerptSource: null, excerpt: "Voir avec @Alice" }).where(eq(pageMentions.mentionId, "legacy")).run();
    expect((await write(mention("legacy", aliceId, "Alice"), { type: "text", text: " tomorrow" })).statusCode).toBe(200);
    expect((await alice.get("/api/comments/notifications")).json().notifications).toEqual([expect.objectContaining({ excerpt: "Voir avec @Alice" })]);
  });

  it("stores a bounded excerpt source for a long paragraph with a page link", async () => {
    const hidden = await boris.createPage(ws, "Field notes");
    const long = "x".repeat(50_000);
    expect((await write({ type: "text", text: long }, mention("long", aliceId, "Alice"), { type: "pageLink", attrs: { pageId: hidden, title: "Field notes" } })).statusCode).toBe(200);
    const row = app.db.select().from(pageMentions).where(eq(pageMentions.mentionId, "long")).get()!;
    expect(Buffer.byteLength(JSON.stringify(row.excerptSource))).toBeLessThan(5_000);
    expect((await alice.get("/api/comments/notifications")).json().notifications).toEqual([expect.objectContaining({ excerpt: `Voir avec ${long}`.slice(0, 200) })]);
  });

  it("shows as @name in Markdown and search, and tells nobody from a template", async () => {
    await write(mention("m1", aliceId, "Alice"), { type: "tableOfContents" });
    expect((await boris.get(`/api/pages/${page}/content`)).json().markdown).toContain("Voir avec @Alice");
    const tpl = await boris.createPage(ws, "Modèle");
    await boris.patch(`/api/pages/${tpl}`, { template: true });
    await boris.put(`/api/pages/${tpl}/shares`, { userId: eveId, role: "viewer" });
    await boris.put(`/api/pages/${tpl}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [mention("t1", eveId, "Eve")] }] } });
    await settle();
    expect((await eve.get("/api/comments/notifications")).json().notifications).toEqual([]);
  });
});
