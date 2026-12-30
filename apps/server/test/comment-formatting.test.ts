// Comments with formatting, and links in them to pages and items. The comment holds the page's id alone: its title, key and
// status are looked up for each reader, and the page lists the comment's page among its backlinks.
import type { ActivityPage } from "@nibloft/shared/activity";
import type { Backlink, CommentThread, LinkedPages } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commentLinks, comments } from "../src/db/schema.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const GONE = "00000000-0000-4000-8000-000000000000";
let app: FastifyInstance;
let boris: Client;
let alice: Client;
let team: string;
/** Alice reads the page and WEB-1; of ACME-1 and the page "Plans" she knows nothing. */
let page: string;
let item: string;
let secret: string;
let plans: string;
let pushed: { title: string; body: string }[];

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};

async function row(workspaceId: string, prefix: string, title: string) {
  const id = ok(await boris.post("/api/databases", { workspaceId, parentId: null, title: "Items" })).database.id as string;
  ok(await boris.post(`/api/databases/${id}/properties`, { name: "No", type: "unique_id", config: { prefix } }));
  ok(await boris.post(`/api/databases/${id}/properties`, { name: "State", type: "status" }));
  return ok(await boris.post(`/api/databases/${id}/rows`, { title })).row.id as string;
}

beforeEach(async () => {
  pushed = [];
  app = await makeApp(undefined, {}, { pushSender: async (_sub, payload) => void pushed.push(JSON.parse(payload)) });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
  await alice.post("/api/reminders/push-subscriptions", { endpoint: "https://push.example.com/alice", keys: { p256dh: "k", auth: "a" } });
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "editor" }));
  const own = await boris.personalWorkspace();
  page = await boris.createPage(team, "Agenda");
  item = await row(team, "WEB", "Fix login");
  secret = await row(own, "ACME", "Takeover");
  plans = await boris.createPage(own, "Plans");
});
afterEach(() => app.close());

const say = async (body: string, format?: string, by = boris, on = page) =>
  ok<{ thread: CommentThread }>(await by.post(`/api/pages/${on}/comments`, { body, format })).thread;
const threads = async (by = boris) => ok<{ threads: CommentThread[] }>(await by.get(`/api/pages/${page}/comments`)).threads;
const backlinks = async (id: string, by = boris) => ok<{ pages: Backlink[] }>(await by.get(`/api/pages/${id}/backlinks`)).pages;
const links = async (by = alice, query = "") => ok<LinkedPages>(await by.get(`/api/pages/${page}/comments/links${query}`));
const to = (id: string, words = "@") => `[${words}](/page/${id})`;

describe("the formatting of a comment", () => {
  it("is kept, and what is sent without one is the text as it stands", async () => {
    const plain = await say("2 * 3 * 4, _not_ **this**");
    expect(plain.comments[0]).toMatchObject({ body: "2 * 3 * 4, _not_ **this**", format: "plain" });
    const marked = await say("**This**, and\n```\nError: x\n```", "markdown");
    expect(marked.comments[0]).toMatchObject({ body: "**This**, and\n```\nError: x\n```", format: "markdown" });
    const replied = ok(await alice.post(`/api/comments/threads/${plain.id}/replies`, { body: "- a\n- b", format: "markdown" })).thread;
    expect(replied.comments.map((c: { format: string }) => c.format)).toEqual(["plain", "markdown"]);
    ok(await boris.post(`/api/pages/${page}/comments`, { body: "<b>x</b>", format: "html" }), 400);
  });

  it("stays as it was when only the text is changed, and changes when asked", async () => {
    const [plain, marked] = [(await say("a * b")).comments[0]!, (await say("*a* b", "markdown")).comments[0]!];
    const change = async (id: string, input: object) => ok(await boris.patch(`/api/comments/${id}`, input)).thread.comments[0];
    expect(await change(plain.id, { body: "a * b * c" })).toMatchObject({ body: "a * b * c", format: "plain" });
    expect(await change(marked.id, { body: "*a* c" })).toMatchObject({ body: "*a* c", format: "markdown" });
    expect(await change(plain.id, { body: "**a**", format: "markdown" })).toMatchObject({ body: "**a**", format: "markdown" });
    expect(await change(plain.id, { body: "**a**", format: "plain" })).toMatchObject({ body: "**a**", format: "plain" });
  });

  it("keeps the limit of 10,000 characters, also for what is stored in place of what was sent", async () => {
    ok(await boris.post(`/api/pages/${page}/comments`, { body: "*".repeat(10_001), format: "markdown" }), 400);
    const { id, comments: said } = await say("*".repeat(10_000), "markdown");
    expect(said[0]!.body).toHaveLength(10_000);
    // Each link is stored one character longer than this.
    const grows = `${to(item, "")} `.repeat(212);
    expect(grows.length).toBeLessThanOrEqual(10_000);
    const input = { body: grows, format: "markdown" };
    ok(await boris.post(`/api/pages/${page}/comments`, input), 400);
    ok(await boris.post(`/api/comments/threads/${id}/replies`, input), 400);
    ok(await boris.patch(`/api/comments/${said[0]!.id}`, input), 400);
  });

  it("names people only where they are named, not in code", async () => {
    const id = await alice.id();
    await say(`\`<@${id}>\` and\n\`\`\`\n<@${id}>\n\`\`\``, "markdown");
    expect(ok(await alice.get("/api/comments/notifications")).notifications).toEqual([]);
    await say(`**<@${id}>** look`, "markdown");
    expect(ok(await alice.get("/api/comments/notifications")).notifications).toMatchObject([{ kind: "mention", excerpt: "@Alice look" }]);
  });
});

describe("a comment where its formatting isn't shown", () => {
  it("is its text without the signs, with the links as each reader may see them", async () => {
    const body = `<@${await alice.id()}> **see** ${to(item)}, ${to(secret)} and [the *log*](https://example.com/log)`;
    const text = (hidden: string) => `@Alice see WEB-1 Fix login, ${hidden} and the log`;
    const thread = await say(body, "markdown");
    expect(pushed).toMatchObject([{ title: "Boris mentioned you in Agenda", body: text("🔒") }]);
    expect(ok(await alice.get("/api/comments/notifications")).notifications[0].excerpt).toBe(text("🔒"));
    expect(ok(await alice.get("/api/notices")).groups[0].notices[0].comment.excerpt).toBe(text("🔒"));

    // The list of what happened to an item.
    ok(await boris.post(`/api/pages/${item}/comments`, { body: `*Same as* ${to(secret)}`, format: "markdown" }));
    const said = async (by: Client) => ok<ActivityPage>(await by.get(`/api/pages/${item}/activity?filter=comments`)).entries.map((e) => "text" in e && e.text);
    expect([await said(boris), await said(alice)]).toEqual([["Same as ACME-1 Takeover"], ["Same as 🔒"]]);

    // An old comment with the same signs keeps them.
    ok(await boris.post(`/api/comments/threads/${thread.id}/replies`, { body: `<@${await alice.id()}> 2 * 3 * 4 [x](y)` }));
    expect(pushed.at(-1)!.body).toBe("@Alice 2 * 3 * 4 [x](y)");
  });
});

describe("a link to a page in a comment", () => {
  it("is stored as its id alone, however it was sent", async () => {
    const sent = `${to(item, "WEB-1 Fix login")} ${to(secret, "ACME-1")} [here](http://localhost:3000/page/${plans}) http://localhost:3000/page/${plans}`;
    await say(sent, "markdown");
    const stored = app.db.select().from(comments).get()!.body;
    expect(stored).toBe([item, secret, plans, plans].map((id) => to(id)).join(" "));
    // In a text without formatting, it is what somebody wrote.
    await say(to(item, "WEB-1"));
    expect((await threads())[1]!.comments[0]!.body).toBe(to(item, "WEB-1"));
    expect(app.db.select().from(commentLinks).all()).toHaveLength(3);
  });

  it("loses its words in an answer and when a comment is changed, too", async () => {
    const thread = await say("a");
    const input = { body: `**See** ${to(secret, "ACME-1 Takeover")}`, format: "markdown" };
    ok(await boris.post(`/api/comments/threads/${thread.id}/replies`, input));
    ok(await boris.patch(`/api/comments/${thread.comments[0]!.id}`, input));
    const stored = () => app.db.select().from(comments).all().map(({ body }) => body);
    expect(stored()).toEqual(Array(2).fill(`**See** ${to(secret)}`));
    // Without a format, it is the one the comment has.
    ok(await boris.patch(`/api/comments/${thread.comments[0]!.id}`, { body: to(secret, "Takeover") }));
    expect(stored()[0]).toBe(to(secret));
  });

  it("is stored for who can't read the page, and says the same of one that never was", async () => {
    const [hidden, gone] = [await say(`x ${to(secret, "Takeover")}`, "markdown", alice), await say(`x ${to(GONE, "Takeover")}`, "markdown", alice)];
    expect(hidden.comments[0]!.body.replace(secret, "ID")).toBe(gone.comments[0]!.body.replace(GONE, "ID"));
    const { pages, items, unavailable } = await links(alice, `?ids=${secret},${GONE}`);
    expect([pages, items, [...unavailable].sort()]).toEqual([[], {}, [secret, GONE].sort()]);
    ok(await alice.get(`/api/pages/${secret}/backlinks`), 404);
    expect((await backlinks(secret)).map(({ id }) => id)).toEqual([page]);
  });

  it("follows the comment's page as it is moved, copied, put in the trash and deleted", async () => {
    await say(`words ${to(item)}`, "markdown", boris, plans);
    const found = async () => (await backlinks(item, alice)).map(({ title }) => title);
    expect(await found()).toEqual([]);
    ok(await boris.post(`/api/pages/${plans}/move`, { workspaceId: team, parentId: page }));
    expect(await found()).toEqual(["Plans"]);
    // A copy has no comments.
    ok(await boris.post(`/api/pages/${plans}/duplicate`));
    expect(await found()).toEqual(["Plans"]);
    // With the page above it, too.
    ok(await boris.delete(`/api/pages/${page}`));
    expect(await found()).toEqual([]);
    ok(await boris.post(`/api/pages/${page}/restore`));
    expect(await found()).toEqual(["Plans"]);
    ok(await boris.delete(`/api/pages/${plans}`));
    ok(await boris.delete(`/api/pages/${plans}/permanent`));
    expect(app.db.select().from(commentLinks).all()).toEqual([]);
  });

  it("shows key, title and status to who may read the page, and nothing of it to anybody else", async () => {
    await say(`${to(item)} ${to(secret)} ${to(plans)} ${to(GONE)}`, "markdown");
    const mine = await links(boris);
    expect(Object.values(mine.items).map(({ key }) => key).sort()).toEqual(["ACME-1", "WEB-1"]);
    expect(mine.unavailable).toEqual([GONE]);
    for (const answer of [await links(), await links(alice, `?ids=${[item, secret, plans, GONE].join()}`)]) {
      expect(answer.pages.map(({ id, title }) => [id, title])).toEqual([[item, "Fix login"]]);
      expect(Object.keys(answer.items)).toEqual([item]);
      expect([...answer.unavailable].sort()).toEqual([secret, plans, GONE].sort());
      expect(JSON.stringify(answer)).not.toMatch(/Takeover|ACME|Plans/);
    }
    expect(JSON.stringify(await threads(alice))).not.toMatch(/Takeover|ACME|Plans/);
    const outsider = await inviteUser(app, boris, { name: "Zoé", email: "zoe@example.com", password: "zoe-password" });
    ok(await outsider.get(`/api/pages/${page}/comments/links`), 404);
    ok(await outsider.get(`/api/pages/${GONE}/comments/links`), 404);
    ok(await alice.get(`/api/pages/${page}/comments/links?ids=${Array.from({ length: 51 }, (_, i) => `x${i}`).join()}`), 400);
  });

  it("is a backlink of the page until the comment no longer has it", async () => {
    const thread = await say(`**Please** look at ${to(item)}`, "markdown");
    expect(await backlinks(item, alice)).toMatchObject([
      { id: page, title: "Agenda", excerpt: "Please look at WEB-1 Fix login", comment: { threadId: thread.id } },
    ]);
    const { comments: said } = ok(await alice.post(`/api/comments/threads/${thread.id}/replies`, { body: `Also ${to(item)}`, format: "markdown" })).thread;
    // The page once, with what was said last.
    expect(await backlinks(item)).toMatchObject([{ id: page, excerpt: "Also WEB-1 Fix login" }]);
    ok(await alice.delete(`/api/comments/${said[1].id}`));
    expect(await backlinks(item)).toMatchObject([{ id: page, excerpt: "Please look at WEB-1 Fix login" }]);
    ok(await boris.patch(`/api/comments/${said[0].id}`, { body: `At ${to(plans)}` }));
    expect([await backlinks(item), (await backlinks(plans)).map(({ id }) => id)]).toEqual([[], [page]]);
    ok(await boris.delete(`/api/comments/${said[0].id}`));
    expect(await backlinks(plans)).toEqual([]);
    expect(app.db.select().from(commentLinks).all()).toEqual([]);
  });

  it("is a backlink only for who may read the page of the comment, and not of the page itself", async () => {
    ok(await boris.post(`/api/pages/${plans}/comments`, { body: `Until ${to(item)}, ${to(plans)}`, format: "markdown" }));
    expect((await backlinks(item)).map(({ id }) => id)).toEqual([plans]);
    expect(await backlinks(item, alice)).toEqual([]);
    expect(await backlinks(plans)).toEqual([]);
    ok(await boris.delete(`/api/pages/${plans}`));
    expect(await backlinks(item)).toEqual([]);
  });

  it("is listed once for a page whose text links there too", async () => {
    ok(await boris.put(`/api/pages/${page}/content`, { markdown: `See [Fix login](http://localhost:3000/page/${item})` }));
    await say(`Look at ${to(item)}`, "markdown");
    const found = await backlinks(item);
    expect(found).toHaveLength(1);
    expect(found[0]).not.toHaveProperty("comment");
  });
});

describe("a token for one space", () => {
  /** Requests with a token of Boris's that reaches the team's space only. */
  async function bot(readOnly: boolean) {
    const { token } = ok(await boris.post("/api/tokens", { name: "bot", workspaceIds: [team], readOnly, expiresInDays: null }));
    return (method: "GET" | "POST", url: string, body?: object) => new Client(app).request(method, url, body, { authorization: `Bearer ${token}` });
  }

  it("gets nothing of a page elsewhere that a comment links to", async () => {
    const ask = await bot(true);
    ok(await ask("GET", `/api/pages/${secret}`), 404);
    await say(`Same as ${to(secret)}`, "markdown", boris, item);
    await say(`See ${to(item)} and ${to(secret)}`, "markdown");
    const { entries } = ok<ActivityPage>(await ask("GET", `/api/pages/${item}/activity?filter=comments`));
    expect(entries.map((entry) => "text" in entry && entry.text)).toEqual(["Same as 🔒"]);
    const { pages } = ok<{ pages: Backlink[] }>(await ask("GET", `/api/pages/${item}/backlinks`));
    expect(pages.map(({ excerpt }) => excerpt)).toEqual(["See WEB-1 Fix login and 🔒"]);
  });

  it("writes comments that tell others what they may read, wherever it is", async () => {
    const two = ok(await boris.post("/api/workspaces", { name: "Two" })).workspace.id;
    ok(await boris.put(`/api/workspaces/${two}/members`, { userId: await alice.id(), role: "editor" }));
    const other = await boris.createPage(two, "Elsewhere");
    const ask = await bot(false);
    ok(await ask("POST", `/api/pages/${page}/comments`, { body: `<@${await alice.id()}> ${to(other)} ${to(secret)}`, format: "markdown" }));
    expect(pushed.map(({ body }) => body)).toEqual(["@Alice Elsewhere 🔒"]);
    expect(ok(await alice.get("/api/notices")).groups[0].notices[0].comment.excerpt).toBe("@Alice Elsewhere 🔒");
  });
});

it("is safe in e-mails, which show its text and nothing of a page that isn't the reader's", async () => {
  await app.close();
  const mails: { to: string; html: string; text: string }[] = [];
  app = await makeApp(undefined, {}, { mailSender: async (mail) => void mails.push(mail as (typeof mails)[number]) });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
  const carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "carl-password", locale: "en" });
  ok(await boris.put("/api/admin/mail", { provider: "smtp", from: "N <n@example.com>", smtp: { host: "127.0.0.1", port: 25, security: "none", user: "" } }));
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const person of [alice, carl]) {
    ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await person.id(), role: "editor" }));
    ok(await person.put("/api/account/email", { mentions: true, replies: true, watched: true }));
  }
  page = await boris.createPage(team, "Agenda");
  secret = await boris.createPage(await boris.personalWorkspace(), "Takeover");
  ok(await carl.put(`/api/pages/${page}/watch`, { watching: true }));
  await say(`<@${await alice.id()}> **<img src=x onerror=alert(1)>** [click](https://evil.example/x) ${to(secret)} \`<script>1</script>\``, "markdown");
  for (let i = 0; i < 2; i++) {
    await app.eventDelivery.idle();
    await app.mailer.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  }
  await app.eventDelivery.idle();
  await app.mailer.idle();
  // One who is mentioned, one who watches the page.
  expect(new Set(mails.map(({ to }) => to))).toEqual(new Set(["alice@example.com", "carl@example.com"]));
  for (const { html, text } of mails) {
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toMatch(/<img src=x|<script>|Takeover|evil\.example/);
    expect(text).not.toMatch(/Takeover|\*\*/);
  }
});
