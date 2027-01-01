// The web links and pages under "Links" of a page on the iPad against the real server: read and kept with their date, added
// and removed without a connection, and nothing of them for somebody who may not see it (pageLinks/).
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { inviteUser } from "../../../server/test/helpers.ts";
import { mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { clearDatabaseProjections, clearSelection } from "../../src/database/model/purge";
import { linksOnServer } from "../../src/pageLinks/wire";
import { purgePageData, purgeReplicaDerivedData } from "../../src/storage/base/purge";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const address = (name) => `https://${name}.invalid/`;

async function setup() {
  const f = await fixture(cleanup);
  const { browser: admin } = f;
  const { app } = f.instance;
  const alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.test", password: "alice-passphrase", locale: "en" });
  const team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const member = async (role) => ok(await admin.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role }));
  await member("editor");
  const plan = await admin.createPage(team, "Plan");
  const hours = await admin.createPage(team, "Opening hours");
  const secret = await admin.createPage(await admin.personalWorkspace(), "Takeover of Acme");
  const root = makeTestTempDir("nibloft-page-links-");
  cleanup.push(() => removeTestTempDir(root));

  /** What the browser gives somebody of a page. */
  const web = async (page, client = admin) => ({
    web: ok(await client.get(`/api/pages/${page}/web-links`)).links.map(({ url }) => url),
    links: ok(await client.get(`/api/pages/${page}/page-links`)).links.map(({ id }) => id),
    linkedFrom: ok(await client.get(`/api/pages/${page}/page-links`)).linkedFrom.map(({ id }) => id),
  });

  const connected = await f.connect(alice.cookie);
  const { engine, replica, model } = await f.open(connected, join(root, "ipad"));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const ask = (page) => engine.askPageLinks(page, (id) => linksOnServer(connected.client, connected.identity, id));
  /** The section as the iPad has it. */
  const pad = async (page) => {
    const shown = await engine.readPageLinks(page);
    return (
      shown && {
        web: shown.web.map(({ url }) => url),
        links: shown.links.map(({ id }) => id),
        linkedFrom: shown.linkedFrom.map(({ id }) => id),
        readAt: shown.readAt,
        waiting: shown.waiting,
      }
    );
  };
  const sync = async () => {
    for (let i = 0; i < 4; i++) {
      await engine.signedIn();
      await engine.sync();
      if (!(await replica.read("SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent')")).length) break;
    }
  };
  const offline = async (run) => {
    f.intercept(() => {
      throw new ConnectionError("offline");
    });
    try {
      return await run();
    } finally {
      f.intercept();
    }
  };
  const addWeb = (page, url, linkId = randomUUID()) => engine.queuePageLink({ type: "webLink.add", payload: { id: page, linkId, url } }).then(() => linkId);
  const addPage = (page, targetId, title) =>
    engine.queuePageLink({ type: "pageLink.add", payload: { id: page, targetId }, target: { id: targetId, title, icon: null, kind: "page", pageType: "document" } });
  const kept = () => replica.read("SELECT * FROM page_link_lists ORDER BY page_id");
  const held = async () => (await engine.readNotSent()).map(({ command, reason }) => [command.type, reason]);
  const sent = () => f.calls.flatMap(({ request }) => request.commands).filter(({ type }) => /^(web|page)Link\./.test(type));
  return { f, admin, alice, team, member, plan, hours, secret, web, engine, replica, model, ask, pad, sync, offline, addWeb, addPage, kept, held, sent };
}

describe("the section “Links” on the iPad", () => {
  it("adds and removes a web link and a page without a connection, and has both sides complete after the sync", async () => {
    const s = await setup();
    const old = ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("old") })).link;
    await s.ask(s.plan);
    const { readAt } = await s.pad(s.plan);
    expect(readAt).toBeGreaterThan(0);

    await s.offline(async () => {
      await s.addWeb(s.plan, address("new"));
      await s.addPage(s.plan, s.hours, "Opening hours");
      await s.engine.queuePageLink({ type: "webLink.remove", payload: { id: s.plan, linkId: old.id } });
      expect(await s.pad(s.plan)).toEqual({ web: [address("new")], links: [s.hours], linkedFrom: [], readAt, waiting: true });
      // The other end shows it too, also where nothing was ever read of it.
      expect(await s.pad(s.hours)).toEqual({ web: [], links: [], linkedFrom: [s.plan], readAt: undefined, waiting: true });
    });
    expect(s.sent()).toEqual([]);

    await s.sync();
    expect(await s.held()).toEqual([]);
    expect(await s.web(s.plan)).toEqual({ web: [address("new")], links: [s.hours], linkedFrom: [] });
    expect(await s.web(s.hours)).toEqual({ web: [], links: [], linkedFrom: [s.plan] });
    // Before the server is asked again.
    expect(await s.pad(s.plan)).toMatchObject({ web: [address("new")], links: [s.hours], waiting: false });

    await s.ask(s.plan);
    const [added] = (await s.engine.readPageLinks(s.plan)).web;
    await s.offline(async () => {
      await s.engine.queuePageLink({ type: "webLink.remove", payload: { id: s.plan, linkId: added.id } });
      await s.engine.queuePageLink({ type: "pageLink.remove", payload: { id: s.plan, targetId: s.hours } });
      expect(await s.pad(s.plan)).toMatchObject({ web: [], links: [], waiting: true });
    });
    await s.sync();
    expect(await s.held()).toEqual([]);
    expect(await s.web(s.plan)).toEqual({ web: [], links: [], linkedFrom: [] });
    expect(await s.web(s.hours)).toEqual({ web: [], links: [], linkedFrom: [] });
    expect(await s.pad(s.plan)).toMatchObject({ web: [], links: [], waiting: false });
  });

  it("takes links on and to a page that was itself made without a connection, and sends them after it", async () => {
    const s = await setup();
    const draft = randomUUID();
    await s.offline(async () => {
      await s.engine.enqueue({
        type: "page.create",
        payload: { id: draft, workspaceId: s.team, title: "Draft", parentId: null, linkInParent: false },
        base: {},
        dependsOn: [],
      });
      await s.addWeb(draft, address("draft"));
      await s.addPage(s.plan, draft, "Draft");
      expect(await s.pad(draft)).toMatchObject({ web: [address("draft")], linkedFrom: [s.plan], waiting: true });
      const [created, web, linked] = await s.replica.read("SELECT id, command FROM sync_outbox ORDER BY rowid");
      expect([web, linked].map(({ command }) => JSON.parse(command).dependsOn)).toEqual([[created.id], [created.id]]);
    });
    await s.sync();
    expect(await s.held()).toEqual([]);
    expect(await s.web(draft)).toEqual({ web: [address("draft")], links: [], linkedFrom: [s.plan] });
    expect(await s.web(s.plan)).toMatchObject({ links: [draft] });
  });

  it("keeps the last answer with its date, and sends nothing of what was added and removed before it left", async () => {
    const s = await setup();
    ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("docs") }));
    await s.ask(s.plan);
    const before = await s.pad(s.plan);

    await s.offline(async () => {
      await expect(s.ask(s.plan)).rejects.toThrow();
      expect(await s.pad(s.plan)).toEqual(before);
      const linkId = await s.addWeb(s.plan, address("mistake"));
      await s.addPage(s.plan, s.hours, "Opening hours");
      await s.engine.queuePageLink({ type: "webLink.remove", payload: { id: s.plan, linkId } });
      await s.engine.queuePageLink({ type: "pageLink.remove", payload: { id: s.plan, targetId: s.hours } });
      expect(await s.pad(s.plan)).toEqual(before);
    });
    await s.sync();
    expect(s.sent()).toEqual([]);
  });

  it("has nothing of a page that this account can't read, not even that there is one", async () => {
    const s = await setup();
    await s.admin.post(`/api/pages/${s.plan}/page-links`, { pageId: s.hours });
    await s.ask(s.plan);
    const lists = async () => (await s.kept()).map(({ page_id, addresses, links, linked_from }) => [page_id, addresses, links, linked_from]);
    const without = await lists();

    ok(await s.admin.post(`/api/pages/${s.plan}/page-links`, { pageId: s.secret }));
    await s.ask(s.plan);
    expect(await lists()).toEqual(without);
    expect(JSON.stringify(await s.kept())).not.toContain(s.secret);
    expect(await s.pad(s.plan)).toMatchObject({ links: [s.hours] });
  });

  it("drops what it kept when the access is taken away while offline, and locks the waiting changes until it is given back", async () => {
    const s = await setup();
    ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("docs") }));
    await s.ask(s.plan);
    await s.offline(async () => {
      await s.addWeb(s.plan, address("late"));
    });
    ok(await s.admin.delete(`/api/workspaces/${s.team}/members/${await s.alice.id()}`));

    await s.sync();
    expect(await s.kept()).toEqual([]);
    expect(await s.pad(s.plan)).toBeUndefined();
    expect(await s.web(s.plan)).toMatchObject({ web: [address("docs")] });
    // Nothing of it is listed, to be copied or discarded, and nothing was sent.
    expect(await s.held()).toEqual([]);
    expect(s.sent()).toEqual([]);

    await s.member("editor");
    await s.sync();
    expect(await s.web(s.plan)).toMatchObject({ web: [address("docs"), address("late")] });
    expect(s.sent()).toHaveLength(1);
  });

  it("locks the waiting changes of an item with the access to its database, and sends them once it is back", async () => {
    const s = await setup();
    const databaseId = ok(await s.admin.post("/api/databases", { workspaceId: s.team, parentId: null, title: "Items" })).database.id;
    const item = ok(await s.admin.post(`/api/databases/${databaseId}/rows`, { title: "Fix login" })).row.id;
    await s.sync();
    await follow(s.model, { databaseId });
    await s.offline(async () => {
      await s.addWeb(item, address("ticket"));
    });
    await s.member("viewer");
    await s.sync();
    expect(await s.held()).toEqual([]);
    expect(s.sent()).toEqual([]);

    await s.member("editor");
    await s.sync();
    expect(await s.web(item)).toMatchObject({ web: [address("ticket")] });
    expect(s.sent()).toHaveLength(1);
  });

  it("shows nothing of a page past its space's offline limit, names it on no other page, and takes no change of it", async () => {
    const s = await setup();
    const diary = await s.alice.createPage(await s.alice.personalWorkspace(), "Diary");
    ok(await s.alice.post(`/api/pages/${diary}/page-links`, { pageId: s.plan }));
    ok(await s.alice.post(`/api/pages/${s.hours}/page-links`, { pageId: diary }));
    await s.sync();
    await s.ask(s.plan);
    await s.ask(diary);
    await s.offline(async () => {
      await s.addWeb(s.plan, address("waiting"));
    });
    const path = `${mobileApiPrefix}/workspaces/${s.team}/policy`;
    const body = JSON.stringify({ revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: null });
    const headers = { "nibloft-offline-authorization": "enabled", "nibloft-server-time": "1000", "nibloft-offline-authorized-until": "1000" };
    s.f.intercept((asked) => (asked === path ? { status: 200, body, headers } : undefined));
    await s.sync();

    expect(s.sent()).toEqual([]);
    expect(await s.held()).toEqual([]);
    expect(await s.pad(s.plan)).toBeUndefined();
    expect(await s.pad(diary)).toMatchObject({ links: [], linkedFrom: [] });
    await expect(s.addWeb(s.plan, address("new"))).rejects.toThrow();

    s.f.intercept();
    await s.sync();
    expect(await s.web(s.plan)).toMatchObject({ web: [address("waiting")] });
    expect(await s.pad(diary)).toMatchObject({ links: [s.plan], linkedFrom: [s.hours] });
  });

  it("locks all five kinds of change while the account may only view or not read the page, and sends each once after", async () => {
    const s = await setup();
    const other = await s.admin.createPage(s.team, "Other");
    const renamed = ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("renamed") })).link.id;
    const removed = ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("removed") })).link.id;
    ok(await s.admin.post(`/api/pages/${s.plan}/page-links`, { pageId: s.hours }));
    await s.sync();
    await s.ask(s.plan);
    await s.offline(async () => {
      await s.addWeb(s.plan, address("added"));
      await s.engine.queuePageLink({ type: "webLink.rename", payload: { id: s.plan, linkId: renamed, title: "New name" } });
      await s.engine.queuePageLink({ type: "webLink.remove", payload: { id: s.plan, linkId: removed } });
      await s.addPage(s.plan, other, "Other");
      await s.engine.queuePageLink({ type: "pageLink.remove", payload: { id: s.plan, targetId: s.hours } });
    });

    await s.member("viewer");
    await s.sync();
    expect(s.sent()).toEqual([]);
    expect(await s.held()).toEqual([]);
    // Read-only, as the server has it.
    await s.ask(s.plan);
    expect(await s.pad(s.plan)).toMatchObject({ web: [address("renamed"), address("removed")], links: [s.hours], waiting: false });

    ok(await s.admin.delete(`/api/workspaces/${s.team}/members/${await s.alice.id()}`));
    await s.sync();
    expect(s.sent()).toEqual([]);
    expect(await s.held()).toEqual([]);

    await s.member("editor");
    await s.sync();
    await s.sync();
    expect(await s.held()).toEqual([]);
    expect(s.sent().map(({ type }) => type).sort()).toEqual(["pageLink.add", "pageLink.remove", "webLink.add", "webLink.remove", "webLink.rename"]);
    expect(await s.web(s.plan)).toEqual({ web: [address("renamed"), address("added")], links: [other], linkedFrom: [] });
    expect(ok(await s.admin.get(`/api/pages/${s.plan}/web-links`)).links[0].title).toBe("New name");
  });

  it("tells that an item's page link was refused for its other end", async () => {
    const s = await setup();
    const second = ok(await s.admin.post("/api/workspaces", { name: "Second" })).workspace.id;
    ok(await s.admin.put(`/api/workspaces/${second}/members`, { userId: await s.alice.id(), role: "editor" }));
    const target = await s.admin.createPage(second, "Elsewhere");
    const databaseId = ok(await s.admin.post("/api/databases", { workspaceId: s.team, parentId: null, title: "Items" })).database.id;
    const item = ok(await s.admin.post(`/api/databases/${databaseId}/rows`, { title: "Fix login" })).row.id;
    await s.sync();
    await follow(s.model, { databaseId });
    await s.offline(async () => {
      await s.addPage(item, target, "Elsewhere");
    });
    ok(await s.admin.delete(`/api/workspaces/${second}/members/${await s.alice.id()}`));

    await s.sync();
    expect(await s.held()).toEqual([["pageLink.add", "no_permission"]]);
  });

  it("drops what it kept when the server says the page can't be read, before the copy has heard of it", async () => {
    const s = await setup();
    ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("docs") }));
    await s.ask(s.plan);
    ok(await s.admin.delete(`/api/workspaces/${s.team}/members/${await s.alice.id()}`));

    await expect(s.ask(s.plan)).rejects.toThrow();
    expect(await s.kept()).toEqual([]);
  });

  it("drops a list that names a page which is gone, and takes a refused change out of the section", async () => {
    const s = await setup();
    ok(await s.admin.post(`/api/pages/${s.plan}/page-links`, { pageId: s.hours }));
    await s.ask(s.plan);
    ok(await s.admin.delete(`/api/pages/${s.hours}`));
    await s.sync();
    expect(JSON.stringify(await s.kept())).not.toContain(s.hours);

    await s.ask(s.plan);
    await s.offline(async () => {
      await s.addWeb(s.plan, address("late"));
    });
    ok(await s.admin.patch(`/api/pages/${s.plan}`, { locked: true }));
    await s.sync();
    expect(await s.held()).toEqual([["webLink.add", "locked"]]);
    await s.ask(s.plan);
    expect(await s.pad(s.plan)).toMatchObject({ web: [], waiting: false });
  });

  it("does the same for an item, and drops its lists with the last copy of it on this iPad", async () => {
    const s = await setup();
    const databaseId = ok(await s.admin.post("/api/databases", { workspaceId: s.team, parentId: null, title: "Items" })).database.id;
    const item = ok(await s.admin.post(`/api/databases/${databaseId}/rows`, { title: "Fix login" })).row.id;
    await s.sync();
    await follow(s.model, { databaseId });

    await s.offline(async () => {
      await s.addWeb(item, address("ticket"));
      await s.addPage(item, s.hours, "Opening hours");
      expect(await s.pad(item)).toMatchObject({ web: [address("ticket")], links: [s.hours], waiting: true });
    });
    await s.sync();
    expect(await s.held()).toEqual([]);
    expect(await s.web(item)).toEqual({ web: [address("ticket")], links: [s.hours], linkedFrom: [] });
    await s.ask(item);
    await s.ask(s.hours);
    expect(await s.pad(s.hours)).toMatchObject({ linkedFrom: [item] });
    expect(await s.kept()).toHaveLength(2);

    ok(await s.admin.delete(`/api/pages/${item}`));
    await s.sync();
    await s.model.refresh({ databaseId });
    expect(JSON.stringify(await s.kept())).not.toContain(item);
    expect(await s.pad(item)).toBeUndefined();
  });

  it("drops the list of an item whose database is no longer kept on this iPad", async () => {
    const s = await setup();
    const databaseId = ok(await s.admin.post("/api/databases", { workspaceId: s.team, parentId: null, title: "Items" })).database.id;
    const item = ok(await s.admin.post(`/api/databases/${databaseId}/rows`, { title: "Fix login" })).row.id;
    await s.sync();
    await follow(s.model, { databaseId });
    await s.ask(item);
    await s.ask(s.plan);
    expect((await s.kept()).map(({ page_id }) => page_id).sort()).toEqual([item, s.plan].sort());

    await s.model.unfollow({ databaseId });
    expect((await s.kept()).map(({ page_id }) => page_id)).toEqual([s.plan]);
  });

  it("drops what it kept when what the account may do changes, and reads it anew", async () => {
    const s = await setup();
    ok(await s.admin.post(`/api/pages/${s.plan}/web-links`, { url: address("docs") }));
    await s.ask(s.plan);
    await s.member("viewer");
    await s.sync();
    expect(await s.kept()).toEqual([]);
    expect(await s.pad(s.plan)).toMatchObject({ web: [], readAt: undefined });
    await s.ask(s.plan);
    expect(await s.pad(s.plan)).toMatchObject({ web: [address("docs")] });
  });

  it("refuses a page that this account can't read as one that isn't there, and forgets the list", async () => {
    const s = await setup();
    await s.ask(s.plan);
    await s.addPage(s.plan, s.secret, "Guessed");
    await s.sync();
    expect(await s.held()).toEqual([["pageLink.add", "no_permission"]]);
    expect(await s.kept()).toEqual([]);
    expect(await s.pad(s.plan)).toMatchObject({ links: [] });
    expect(await s.web(s.plan)).toMatchObject({ links: [] });
  });

  it("counts a pair that somebody linked the other way round meanwhile as done", async () => {
    const s = await setup();
    await s.offline(async () => {
      await s.addPage(s.plan, s.hours, "Opening hours");
    });
    ok(await s.admin.post(`/api/pages/${s.hours}/page-links`, { pageId: s.plan }));
    await s.sync();
    expect(await s.held()).toEqual([]);
    await s.ask(s.plan);
    expect(await s.pad(s.plan)).toMatchObject({ links: [], linkedFrom: [s.hours] });
  });
});

/** An answer of the server, with something happening on the iPad before it arrives. */
const answerAfter = (happening, lists = { web: [], links: [], linkedFrom: [] }) => async () => {
  await happening();
  return lists;
};

describe("what the iPad keeps of the section “Links”", () => {
  /** A page that names another, a page of its own, and an item: lists of all of them kept. */
  async function keeping() {
    const s = await setup();
    const other = await s.admin.createPage(s.team, "Other");
    ok(await s.admin.post(`/api/pages/${s.plan}/page-links`, { pageId: s.hours }));
    const databaseId = ok(await s.admin.post("/api/databases", { workspaceId: s.team, parentId: null, title: "Items" })).database.id;
    const item = ok(await s.admin.post(`/api/databases/${databaseId}/rows`, { title: "Fix login" })).row.id;
    await s.sync();
    await follow(s.model, { databaseId });
    for (const page of [s.plan, s.hours, other, item]) await s.ask(page);
    const pages = async () => (await s.kept()).map(({ page_id }) => page_id).sort();
    expect(await pages()).toEqual([s.plan, s.hours, other, item].sort());
    const run = (task) => s.replica.write(task);
    return { ...s, other, databaseId, item, pages, run };
  }

  it("goes with a page that is purged, and with every list that names it", async () => {
    const s = await keeping();
    await s.run((tx) => purgePageData(tx, s.hours, false, Date.now(), false));
    expect(await s.pages()).toEqual([s.other, s.item].sort());
  });

  it("goes as a whole when what the account kept here is removed, as at a sign-out", async () => {
    const s = await keeping();
    await s.run((tx) => purgeReplicaDerivedData(tx));
    expect(await s.pages()).toEqual([]);
  });

  it("goes with an item when its copy of the database is cleared", async () => {
    const s = await keeping();
    const [{ key }] = await s.replica.read("SELECT key FROM database_selections WHERE database_id = ?", [s.databaseId]);
    await s.run((tx) => clearSelection(tx, key));
    expect(await s.pages()).toEqual([s.plan, s.hours, s.other].sort());
  });

  it("goes as a whole when every copy of a database is cleared", async () => {
    const s = await keeping();
    await s.run((tx) => clearDatabaseProjections(tx));
    expect(await s.pages()).toEqual([]);
  });

  it("goes with an item that has left the copy of its database", async () => {
    const s = await keeping();
    ok(await s.admin.delete(`/api/pages/${s.item}`));
    await s.model.refresh({ databaseId: s.databaseId });
    expect(await s.pages()).toEqual([s.plan, s.hours, s.other].sort());
  });

  it("goes with an item that a copy read anew doesn't have", async () => {
    const s = await keeping();
    ok(await s.admin.delete(`/api/pages/${s.item}`));
    // Without a position the whole copy is sent again, and names no row that went.
    await s.run((tx) =>
      tx.run(
        { table: "database_selections" },
        "UPDATE database_selections SET session = NULL, generation = NULL, position = NULL, state = NULL, fence = fence + 1 WHERE database_id = ?",
        [s.databaseId],
      ),
    );
    await s.model.refresh({ databaseId: s.databaseId });
    expect(await s.pages()).toEqual([s.plan, s.hours, s.other].sort());
  });

  it("takes no answer for a page that went while the server was asked", async () => {
    const s = await keeping();
    await s.run((tx) => purgePageData(tx, s.plan, false, Date.now(), false));
    await s.engine.askPageLinks(
      s.plan,
      answerAfter(() => s.run((tx) => tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames WHERE key = 'page:' || ?", [s.plan]))),
    );
    expect(await s.pages()).not.toContain(s.plan);
  });

  it("takes no answer from before a change that reached the server meanwhile", async () => {
    const s = await keeping();
    await s.engine.askPageLinks(
      s.other,
      answerAfter(async () => {
        await s.addWeb(s.other, address("meanwhile"));
        await s.sync();
      }),
    );
    expect(await s.pad(s.other)).toMatchObject({ web: [address("meanwhile")], waiting: false });
  });

  it.each([
    ["after another sign-in", "session = 'another'"],
    ["while what the account may do is read anew", "reset = 'grants_changed'"],
  ])("takes no answer that arrives %s", async (_when, set) => {
    const s = await keeping();
    const before = await s.kept();
    await s.engine.askPageLinks(
      s.plan,
      answerAfter(() => s.run((tx) => tx.run({ table: "sync_catalog" }, `UPDATE sync_catalog SET ${set}`)), {
        web: [{ id: "late", url: address("late"), title: null }],
        links: [],
        linkedFrom: [],
      }),
    );
    expect(await s.kept()).toEqual(before);
  });

  it("asks once for a page, however many places show it", async () => {
    const s = await setup();
    let asked = 0;
    const ask = answerAfter(() => {
      asked++;
      return new Promise((resolve) => setTimeout(resolve, 20));
    });
    await Promise.all([s.engine.askPageLinks(s.plan, ask), s.engine.askPageLinks(s.plan, ask)]);
    expect(asked).toBe(1);
  });

  it("keeps no title of the other page with a change that the server refused", async () => {
    const s = await setup();
    await s.offline(async () => {
      await s.addPage(s.plan, s.hours, "Opening hours");
    });
    const effects = async () => JSON.stringify(await s.replica.read("SELECT effect FROM sync_outbox"));
    expect(await effects()).toContain("Opening hours");
    ok(await s.admin.patch(`/api/pages/${s.plan}`, { locked: true }));
    await s.sync();
    expect(await s.held()).toEqual([["pageLink.add", "locked"]]);
    expect(await effects()).not.toContain("Opening hours");
  });

  it("leaves changes waiting while the server doesn't say that it takes them", async () => {
    const s = await setup();
    const { transport } = s.engine.services;
    const supports = transport.supportsLinkCommands;
    await s.offline(async () => {
      await s.addWeb(s.plan, address("later"));
    });
    transport.supportsLinkCommands = () => false;
    await s.sync();
    expect(s.sent()).toEqual([]);

    transport.supportsLinkCommands = supports;
    await s.sync();
    expect(s.sent()).toHaveLength(1);
    expect(await s.web(s.plan)).toMatchObject({ web: [address("later")] });
  });

  it("locks the change of an item made without a connection as that of any item of its database", async () => {
    const s = await keeping();
    const draft = randomUUID();
    await s.offline(async () => {
      await s.engine.enqueue({ type: "row.create", payload: { id: draft, databaseId: s.databaseId, values: { title: "Draft" } }, base: {}, dependsOn: [] });
      await s.addWeb(draft, address("draft"));
    });
    const [, { effect }] = await s.replica.read("SELECT effect FROM sync_outbox ORDER BY rowid");
    expect(JSON.parse(effect).linkDatabase).toBe(s.databaseId);
  });
});
