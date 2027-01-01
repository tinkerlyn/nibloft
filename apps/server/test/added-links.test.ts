import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { PAGE_LINKS_MAX, type PageLinkEntry, type PageLinks } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pageLinks } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";

/** Pages that somebody added to the section "Links" of a page (added-links.ts). */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let app: FastifyInstance;
let boris: Client;
/** Has nothing of the space. */
let eve: Client;
/** Guests with an item and nothing else of its database or space: `editor` and `viewer` of it. */
let editor: Client;
let viewer: Client;
let space: string;
let database: string;
let item: string;
/** An ordinary page of the space, such as a specification. */
let spec: string;

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const says = ({ statusCode, body }: LightMyRequestResponse) => [statusCode, statusCode === 200 ? "" : JSON.parse(body).error];
const at = (page: string, target = "") => `/api/pages/${page}/page-links${target && `/${target}`}`;
const add = (page: string, pageId: string, by = boris) => by.post(at(page), { pageId });
const added = async (page: string, pageId: string, by = boris) => ok<{ link: PageLinkEntry }>(await add(page, pageId, by)).link;
const remove = (page: string, target: string, by = boris) => by.delete(at(page, target));
const list = async (page: string, by = boris) => ok<PageLinks>(await by.get(at(page)));
const ids = (entries: PageLinkEntry[]) => entries.map(({ id }) => id);
const both = async (page: string, by = boris) => {
  const { links, linkedFrom } = await list(page, by);
  return [ids(links), ids(linkedFrom)];
};
const row = async (title: string) => ok(await boris.post(`/api/databases/${database}/rows`, { title })).row.id as string;
const share = async (page: string, who: Client, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));
const unshare = async (page: string, who: Client) => ok(await boris.delete(`/api/pages/${page}/shares/${await who.id()}`));
const stored = () => app.db.select().from(pageLinks).all();

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  const person = async (name: string, guest = true) => {
    const made = await inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.test`, password: `${name}-passphrase`, locale: "en" });
    if (guest) app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await made.id());
    return made;
  };
  [eve, editor, viewer] = [await person("Eve", false), await person("Edda"), await person("Vera")];
  database = ok(await boris.post("/api/databases", { workspaceId: space, title: "Items" })).database.id;
  ok(await boris.post(`/api/databases/${database}/properties`, { name: "ID", type: "unique_id", config: { prefix: "WEB" } }));
});
beforeEach(async () => {
  app.db.delete(pageLinks).run();
  item = await row("Fix the login");
  spec = await boris.createPage(space, "Login specification");
  await share(item, editor, "editor");
  await share(item, viewer, "viewer");
});
afterAll(() => app.close());

describe("a link to a page", () => {
  it("shows the page on the item and the item on the page, with its key", async () => {
    const link = await added(item, spec);
    expect(link).toEqual({ id: spec, title: "Login specification", icon: null, kind: "page", pageType: "document" });
    expect(await list(item)).toEqual({ links: [link], linkedFrom: [], canEdit: true });
    const back = await list(spec);
    expect(back.links).toEqual([]);
    expect(back.linkedFrom).toMatchObject([{ id: item, title: "Fix the login", kind: "row", item: { key: expect.stringMatching(/^WEB-\d+$/) } }]);
    // Links in the text are another thing: this one stays whatever is written.
    ok(await boris.put(`/api/pages/${item}/content`, { markdown: "Nothing about it any more." }));
    expect(ids((await list(item)).links)).toEqual([spec]);
    ok(await remove(item, spec));
    expect(await both(item)).toEqual([[], []]);
    expect(await both(spec)).toEqual([[], []]);
    expect(stored()).toEqual([]);
  });

  it("can also go from an ordinary page, and to a database, another item, and a page in another space", async () => {
    const elsewhere = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id as string;
    const far = await boris.createPage(elsewhere, "Far away");
    const other = await row("Other item");
    for (const target of [item, database, far]) await added(spec, target);
    await added(item, other);
    expect(await both(spec)).toEqual([[item, database, far], []]);
    expect(await both(item)).toEqual([[other], [spec]]);
    expect(await both(database)).toEqual([[], [spec]]);
    expect(await both(far)).toEqual([[], [spec]]);
  });

  it("stands once for two pages, whichever of them it was added on", async () => {
    await added(item, spec);
    for (const again of [add(item, spec), add(spec, item)]) expect(says(await again)).toEqual([409, "link_exists"]);
    expect(stored()).toHaveLength(1);
    expect((await remove(spec, item)).statusCode).toBe(404);
    expect((await remove(item, randomUUID())).statusCode).toBe(404);
  });

  it("is refused to the page itself, on a database or a template, and to Home", async () => {
    const home = ok<{ pageId: string }>(await boris.get("/api/home")).pageId;
    const template = await boris.createPage(space, "Template");
    ok(await boris.patch(`/api/pages/${template}`, { template: true }));
    expect(says(await add(item, item))).toEqual([400, "page_link_self"]);
    // Nothing shows which pages link to a synced block.
    const synced = ok<{ id: string }>(await boris.post(`/api/pages/${spec}/synced-blocks`, {})).id;
    for (const refused of [add(database, spec), add(template, spec), add(home, spec), add(item, home), add(item, synced)])
      expect(says(await refused)).toEqual([400, "page_link_kind"]);
    for (const page of [database, template, home]) expect((await list(page)).canEdit).toBe(false);
    expect((await add(item, randomUUID())).statusCode).toBe(404);
    expect((await boris.post(at(item), { pageId: spec, extra: true })).statusCode).toBe(400);
    expect(stored()).toEqual([]);
  });

  it("is not added or removed on a locked page", async () => {
    await added(item, spec);
    ok(await boris.patch(`/api/pages/${item}`, { locked: true }));
    const other = await boris.createPage(space, "Other");
    expect((await add(item, other)).statusCode).toBe(423);
    expect((await remove(item, spec)).statusCode).toBe(423);
    expect((await list(item)).canEdit).toBe(false);
    // The other end may be locked: nothing of it changes.
    await added(other, item);
  });
});

describe("rights", () => {
  it("gives nothing of a page that the reader can't open: no title, no id, no number", async () => {
    const nothing = await Promise.all([editor, viewer].map(async (who) => (await who.get(at(item))).body));
    const own = await boris.createPage(space, "Hidden holder");
    await added(item, spec);
    await added(own, item);
    for (const [i, who] of [editor, viewer].entries()) {
      // The same answer, byte by byte, as when there was no link.
      expect((await who.get(at(item))).body).toBe(nothing[i]);
      for (const page of [spec, own, randomUUID()]) expect(says(await who.get(at(page)))).toEqual([404, "not_found"]);
    }
    expect(await list(item, editor)).toEqual({ links: [], linkedFrom: [], canEdit: true });
    await share(spec, editor, "viewer");
    expect(await both(item, editor)).toEqual([[spec], []]);
    expect(await both(spec, editor)).toEqual([[], [item]]);
    expect(await both(item, viewer)).toEqual([[], []]);
  });

  it("answers a page that one can't read like one that doesn't exist, also where the link is there", async () => {
    await added(item, spec);
    const missing = randomUUID();
    for (const tried of [add(item, spec, editor), add(item, missing, editor), remove(item, spec, editor), remove(item, missing, editor)])
      expect(says(await tried)).toEqual([404, "not_found"]);
    expect((await add(item, spec, editor)).body).toBe((await add(item, missing, editor)).body);
    expect(stored()).toHaveLength(1);
    for (const who of [viewer, eve]) expect([says(await add(item, item, who))[0], says(await remove(item, spec, who))[0]]).toEqual([404, 404]);
  });

  it("is for whoever may edit the page it is on, to pages that they can read", async () => {
    await share(spec, editor, "viewer");
    await added(item, spec, editor);
    expect((await list(item, editor)).canEdit).toBe(true);
    await share(spec, viewer, "viewer");
    expect((await list(item, viewer)).canEdit).toBe(false);
    expect((await remove(item, spec, viewer)).statusCode).toBe(404);
    ok(await remove(item, spec, editor));
    // Only reading it: the spec can't hold a link.
    expect((await add(spec, item, editor)).statusCode).toBe(404);
  });

  it("goes with the access, and comes back with it", async () => {
    await added(item, spec);
    await share(spec, editor, "viewer");
    expect(await both(item, editor)).toEqual([[spec], []]);
    await unshare(spec, editor);
    expect(await both(item, editor)).toEqual([[], []]);
    await share(spec, editor, "viewer");
    expect(await both(item, editor)).toEqual([[spec], []]);
    const away = ok(await boris.post("/api/workspaces", { name: "Away" })).workspace.id as string;
    await unshare(spec, editor);
    ok(await boris.post(`/api/pages/${spec}/move`, { workspaceId: away, parentId: null }));
    expect(await both(item, editor)).toEqual([[], []]);
    expect(await both(item)).toEqual([[spec], []]);
  });

  it("counts only what the person who adds can read towards the most there can be", async () => {
    const insert = app.db.$client.prepare("INSERT INTO pages (id, workspace_id, kind, title, position) VALUES (?, ?, 'page', ?, 0)");
    const link = app.db.$client.prepare("INSERT INTO page_links (page_id, target_id, created_at) VALUES (?, ?, 0)");
    for (let i = 0; i < PAGE_LINKS_MAX; i++) {
      const id = randomUUID();
      insert.run(id, space, `Many ${i}`);
      link.run(item, id);
    }
    await share(spec, editor, "viewer");
    // A hundred that the editor can't read say nothing to them.
    await added(item, spec, editor);
    ok(await remove(item, spec, editor));
    expect(says(await add(item, spec))).toEqual([409, "too_many_links"]);
  });

  it("is held to the spaces of an API token", async () => {
    const elsewhere = ok(await boris.post("/api/workspaces", { name: "Not for the token" })).workspace.id as string;
    const far = await boris.createPage(elsewhere, "Far away");
    await added(item, far);
    await added(item, spec);
    const token = async (workspaceIds: string[], readOnly = false) =>
      bearer(ok(await boris.post("/api/tokens", { name: "Script", workspaceIds, readOnly, expiresInDays: 30 })).token);
    const anyone = new Client(app);
    const limited = await token([space]);
    const listed = ok<PageLinks>(await anyone.request("GET", at(item), undefined, limited));
    expect(ids(listed.links)).toEqual([spec]);
    expect(await anyone.request("POST", at(item), { pageId: far }, limited).then(says)).toEqual([404, "not_found"]);
    expect((await anyone.request("DELETE", at(item, far), undefined, limited)).statusCode).toBe(404);
    ok(await anyone.request("DELETE", at(item, spec), undefined, limited));
    ok(await anyone.request("POST", at(item), { pageId: spec }, limited));
    const reading = await token([space], true);
    ok(await anyone.request("GET", at(item), undefined, reading));
    expect((await anyone.request("POST", at(item), { pageId: spec }, reading)).statusCode).toBe(403);
    expect((await anyone.request("DELETE", at(item, spec), undefined, reading)).statusCode).toBe(403);
    const done = ok(await boris.get("/api/tokens/activity")).activity;
    expect(done.slice(0, 2)).toMatchObject(Array(2).fill({ action: "page.update", pageId: item }));
  });

  it("is told by no public page", async () => {
    await added(item, spec);
    for (const page of [item, spec, database]) {
      const { link } = ok(await boris.put(`/api/pages/${page}/public-link`, {}));
      const visitor = new Client(app);
      const answers = [
        await visitor.get(`/api/public/${link.token}`),
        await visitor.get(`/api/public/${link.token}/pages/${page}`),
        ...(page === database ? [await visitor.get(`/api/public/${link.token}/databases/${database}`)] : []),
      ];
      for (const answer of answers)
        expect(answer.body).not.toMatch(page === spec ? /Fix the login|pageLinks|linkedFrom/ : /Login specification|pageLinks|linkedFrom/);
      expect((await visitor.get(`/api/public/${link.token}/pages/${item}/page-links`)).statusCode).toBe(404);
    }
    expect((await new Client(app).get(at(item))).statusCode).toBe(401);
  });
});

describe("the pages at its ends", () => {
  it("keep it in the trash, show it again after, and take it along for good", async () => {
    const holder = await boris.createPage(space, "Holder");
    await added(item, spec);
    await added(holder, item);
    for (const [gone, page] of [
      [spec, item],
      [holder, item],
    ] as const) {
      ok(await boris.delete(`/api/pages/${gone}`));
      const answer = await list(page);
      expect(ids([...answer.links, ...answer.linkedFrom])).not.toContain(gone);
      expect((await boris.get(at(gone))).statusCode).toBe(404);
      expect((await add(page, gone)).statusCode).toBe(404);
      expect(stored()).toHaveLength(2);
      ok(await boris.post(`/api/pages/${gone}/restore`, {}));
      const back = await list(page);
      expect(ids([...back.links, ...back.linkedFrom])).toContain(gone);
    }
    ok(await boris.delete(`/api/pages/${spec}`));
    ok(await boris.delete(`/api/pages/${spec}/permanent`));
    expect(stored()).toMatchObject([{ pageId: holder, targetId: item }]);
    ok(await boris.delete(`/api/pages/${holder}`));
    ok(await boris.delete(`/api/pages/${holder}/permanent`));
    expect(stored()).toEqual([]);
  });

  it("don't give it to copies", async () => {
    await added(item, spec);
    const other = await row("Points at the item");
    await added(other, item);
    const copies = [
      ok(await boris.post(`/api/databases/${database}/rows/${item}/duplicate`, {})).row.id as string,
      ok(await boris.post(`/api/pages/${spec}/duplicate`, {})).page.id as string,
      ok(await boris.post(`/api/pages/${database}/duplicate`, {})).page.id as string,
    ];
    expect(stored()).toHaveLength(2);
    for (const copy of copies) expect(await both(copy)).toEqual([[], []]);
    expect(await both(item)).toEqual([[spec], [other]]);
  });

  it("keeps the link when whoever added it is gone", async () => {
    const gone = await inviteUser(app, boris, { name: "Gone", email: "gone@example.test", password: "gone-passphrase", locale: "en" });
    await share(item, gone, "editor");
    await share(spec, gone, "viewer");
    await added(item, spec, gone);
    const id = await gone.id();
    expect(stored()[0]!.createdBy).toBe(id);
    app.db.$client.prepare("DELETE FROM users WHERE id = ?").run(id);
    expect(stored()).toMatchObject([{ pageId: item, targetId: spec, createdBy: null }]);
  });
});

it("tells the open pages at both ends, and only whoever can read both", async () => {
  const tab = async (who: Client) => {
    const got: { type: string; pageId: string }[] = [];
    app.liveEvents.connect(await who.id(), {
      write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))),
      end() {},
    } as unknown as ServerResponse);
    return () => {
      app.liveEvents.flush();
      return got
        .splice(0)
        .filter(({ type }) => type === "page-links")
        .map(({ pageId }) => pageId)
        .sort();
    };
  };
  const owner = await tab(boris);
  // Reads the item, and not the specification.
  const one = await tab(viewer);
  // Reads both.
  await share(spec, editor, "viewer");
  const two = await tab(editor);
  const stranger = await tab(eve);
  app.liveEvents.flush();
  for (const read of [owner, one, two, stranger]) read();
  const ends = [item, spec].sort();
  await added(item, spec);
  expect([owner(), one(), two(), stranger()]).toEqual([ends, [], ends, []]);
  ok(await remove(item, spec));
  expect([owner(), one(), two(), stranger()]).toEqual([ends, [], ends, []]);
  // A page that goes for good takes the link along: that the tree changed says so.
  await added(item, spec);
  owner();
  two();
  ok(await boris.delete(`/api/pages/${spec}`));
  ok(await boris.delete(`/api/pages/${spec}/permanent`));
  expect([owner(), one(), two()]).toEqual([[], [], []]);
});

it("tells nothing of a link to somebody who reads the linked page and not the one that holds it", async () => {
  // A guest who is still listed among the members of a space reads it. What is shared with them in a space whose owner has
  // switched guests off they don't.
  const gus = await inviteUser(app, boris, { name: "Gus", email: "gus@example.test", password: "Gus-passphrase", locale: "en" });
  const team = ok(await boris.post("/api/workspaces", { name: "Crew" })).workspace.id as string;
  ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await gus.id(), role: "editor" }));
  app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await gus.id());
  const target = await boris.createPage(team, "Open to Gus");
  await share(spec, gus, "viewer");
  patchPolicy(app.db, { kind: "account", id: await boris.id() }, 0, { features: { guests: false } });
  expect([(await gus.get(at(spec))).statusCode, (await gus.get(at(target))).statusCode]).toEqual([404, 200]);
  const got: string[] = [];
  app.liveEvents.connect(await gus.id(), { write: (chunk: string) => void got.push(chunk), end() {} } as unknown as ServerResponse);
  app.liveEvents.flush();
  got.length = 0;
  await added(spec, target);
  app.liveEvents.flush();
  expect(got.filter((chunk) => chunk.includes("page-links"))).toEqual([]);
  expect(await list(target, gus)).toEqual({ links: [], linkedFrom: [], canEdit: true });
  app.db.$client.prepare("DELETE FROM policies").run();
});
