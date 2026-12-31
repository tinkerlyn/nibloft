import { afterEach, expect, it, vi } from "vitest";
import { inviteUser } from "../../../server/test/helpers.ts";
import { NOTICE_WAIT } from "../../../server/src/notices.ts";
import { ConnectionError } from "../../src/connection/errors";
import { inboxGroups, upcomingReminders } from "../../src/notices/model";
import { mobilePersonalPageSchema } from "../../src/reuse/personal";
import { NOTICE_KINDS } from "../../src/reuse/notices";
import { dismissReminder } from "../../src/reminders/replica";
import { addableOnServer, addOnServer, watchedViewsOnServer, watchersOnServer } from "../../src/notices/watching/wire";
import { replicaMigrations } from "../../src/storage/migrations";
import { cells, follow, ok } from "../sync/cell-edit-fixture.mjs";

/** The inbox and the bell of an iPad against the real server: what arrives, what is done without a connection, and what goes. */

vi.setConfig({ testTimeout: 90_000 });
const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const HOUR = 3600_000;

/** The person "Reporter" has the iPad and a browser; "f.browser" is the owner of the space. */
async function open() {
  const account = await cells(cleanup, { member: true, migrations: replicaMigrations });
  const { f, db, workspaceId, credentials } = account;
  const { app } = f.instance;
  const owner = f.browser;
  const web = await signedIn(app, "reporter@example.test", "reporter-password");
  const me = credentials.identity.userId;
  const who = ok(await owner.post(db + "/properties", { type: "person", name: "Assignee" })).property.id;
  const option = (id, group) => ({ id, name: id, color: "gray", group });
  const config = { options: [option("todo", "todo"), option("done", "done")] };
  const status = ok(await owner.post(db + "/properties", { type: "status", name: "Status", config })).property.id;
  ok(await owner.put(db + "/task-columns", { status, assignee: who, due: null }));
  const device = { offline: false };
  f.intercept(() => {
    if (device.offline) throw new ConnectionError("offline");
  });
  const wait = async () => {
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  };
  const page = async (title) => ok(await owner.post("/api/pages", { workspaceId, title })).page.id;
  const item = async (title, values = {}) => ok(await owner.post(db + "/rows", { title, values })).row.id;
  const comment = async (id, body) => ok(await owner.post(`/api/pages/${id}/comments`, { body })).thread.id;
  const browser = async (list) => {
    const { groups } = ok(await web.get(`/api/notices?list=${list}`));
    return groups.map(({ pageId, notices }) => [pageId, notices.map((notice) => [notice.id, notice.unread])]);
  };
  const ask = (from, id) => from.engine.askWatching(id, (one) => watchersOnServer(credentials.client, credentials.identity, one));
  const bell = async (from, id) => {
    const shown = await from.engine.readWatching(id, { id: me, name: "Reporter" });
    return shown && { watching: shown.watching, waiting: shown.waiting, people: shown.info?.people.map(({ name }) => name) };
  };
  const askViews = (from) => from.engine.askWatchedViews(() => watchedViewsOnServer(credentials.client, credentials.identity));
  return { ...account, app, owner, web, me, who, status, device, wait, page, item, comment, browser, ask, bell, askViews };
}
async function signedIn(app, email, password) {
  const { Client } = await import("../../../server/test/helpers.ts");
  const client = new Client(app);
  ok(await client.post("/api/auth/login", { email, password }));
  return client;
}
const shown = async ({ engine }, list, now = Date.now()) =>
  inboxGroups(await engine.readInbox(), list, now).map(({ pageId, items }) => [pageId, items.map(({ id, unread }) => [id, unread])]);
const idsOf = (groups) => groups.flatMap(([, notices]) => notices.map(([id]) => id));
async function same(account) {
  for (const list of ["open", "later", "done"]) expect(await shown(account, list), list).toEqual(await account.browser(list));
}
/** The app was killed: another one on the same storage. */
async function restarted(account) {
  await account.replica.close();
  return account.f.open(account.credentials);
}
const queued = ({ replica }) => replica.read("SELECT state, reason FROM sync_outbox");

it("shows by item what the browser shows, and what was done offline arrives once, also after a lost answer and a killed app", async () => {
  const account = await open();
  const { engine, f, device, me } = account;
  const [assigned, watched, mentioned, late] = await Promise.all(["Assigned", "Watched", "Mentioned", "Late"].map((title) => account.item(title)));
  const text = await account.page("Notes");
  ok(await account.web.put(`/api/pages/${watched}/watch`, { watching: true }));
  ok(await account.owner.patch(`${account.db}/rows/${assigned}`, { values: { [account.who]: [me] } }));
  await account.comment(watched, "Have a look");
  await account.comment(watched, "And at this");
  const thread = await account.comment(mentioned, `Ping <@${me}>`);
  await account.comment(text, `And <@${me}> here`);
  ok(await account.owner.patch(`${account.db}/rows/${late}`, { values: { [account.who]: [me] } }));
  await account.wait();
  const remind = f.instance.app.db.$client.prepare(
    "INSERT INTO reminders (id, page_id, mention_id, user_id, date, remind_at, text) VALUES (?, ?, ?, ?, '2027-01-01', ?, 'Call')",
  );
  remind.run("due", watched, "m1", me, Date.now() - HOUR);
  remind.run("coming", watched, "m2", me, Date.now() + HOUR);
  expect(await engine.sync()).toEqual({ phase: "idle" });

  await same(account);
  const inbox = await engine.readInbox();
  expect(inbox).toMatchObject({ complete: true, limited: false });
  expect(upcomingReminders(inbox, Date.now()).map(({ id }) => id)).toEqual(["coming"]);
  // What it takes to open an item, and the comment.
  const about = inbox.items.find(({ pageId }) => pageId === mentioned).notice;
  expect(about).toMatchObject({ kind: "mention", comment: { threadId: thread }, page: { title: "Mentioned", databaseId: account.selection.databaseId } });
  expect(inbox.items.find(({ id }) => id === "due").notice.page.databaseId).toBe(account.selection.databaseId);

  device.offline = true;
  const idsAbout = async (id) => (await engine.readInbox()).items.filter((item) => item.pageId === id && item.id !== "coming").map((item) => item.id);
  const until = new Date(Date.now() + HOUR).toISOString();
  await engine.queueNotices({ type: "notices.read", payload: { ids: await idsAbout(assigned) } });
  await engine.queueNotices({ type: "notices.done", payload: { ids: await idsAbout(watched) } });
  await engine.queueNotices({ type: "notices.later", payload: { ids: await idsAbout(mentioned), until } });
  // One still to come has its own command, also on an item, which the catalog doesn't list.
  await dismissReminder(
    engine,
    inbox.items.find(({ id }) => id === "coming"),
  );
  const offline = { open: await shown(account, "open"), later: await shown(account, "later"), done: await shown(account, "done") };
  expect(offline.done).toEqual([[watched, expect.arrayContaining([["due", false]])]]);
  expect(offline.later.map(([id]) => id)).toEqual([mentioned]);
  expect(offline.open.find(([id]) => id === assigned)[1][0][1]).toBe(false);
  expect((await engine.sync()).phase).toBe("retry");
  expect(f.personalCalls).toEqual([]);

  const again = await restarted(account);
  expect(await shown(again, "done")).toEqual(offline.done);
  device.offline = false;
  f.dropPersonalReply();
  await again.engine.sync();
  const sent = f.personalCalls.splice(0);
  expect(sent.map(({ type }) => type)).toEqual(["notices.read", "notices.done", "notices.later", "reminder.dismiss"]);
  const last = await restarted({ ...account, ...again });
  f.skew(60_000);
  await last.engine.sync();
  // The same commands once more, which the server knows: it answers and does nothing.
  expect(f.personalCalls).toEqual(sent);
  expect(await last.engine.sync()).toEqual({ phase: "idle" });
  expect(await queued(last)).toEqual([]);
  await same({ ...account, ...last });
  expect(ok(await account.web.get("/api/reminders")).reminders.map(({ id }) => id)).not.toContain("coming");
  for (const list of ["open", "later", "done"]) expect(await shown(last, list)).toEqual(offline[list]);
});

it("two iPads of one person come to the same inbox", async () => {
  const account = await open();
  const ids = await Promise.all(["One", "Two"].map((title) => account.item(title, { [account.who]: [account.me] })));
  await account.wait();
  const other = await account.f.secondDevice(account.web.cookie);
  await account.engine.sync();
  await other.engine.sync();
  const [first, second] = idsOf(await shown(account, "open"));
  expect(ids).toHaveLength(2);
  await account.engine.queueNotices({ type: "notices.done", payload: { ids: [first] } });
  await other.engine.queueNotices({ type: "notices.done", payload: { ids: [first, second] } });
  await account.engine.sync();
  await other.engine.sync();
  await account.engine.sync();
  await same(account);
  await same({ ...account, ...other });
  expect(idsOf(await shown(account, "done")).sort()).toEqual([first, second].sort());
});

it("the bell: watching and stopping without a connection, who else watches, and off stays off", async () => {
  const account = await open();
  const { engine, device, me, ask, bell } = account;
  const row = await account.item("Item");
  const text = await account.page("Notes");
  await follow(account.model, account.selection);
  await engine.sync();
  ok(await account.owner.put(`/api/pages/${row}/watch`, { watching: true }));
  const owner = ok(await account.owner.get("/api/auth/me")).user.name;
  // Before the server was asked nothing is claimed.
  expect(await bell(account, row)).toEqual({ watching: undefined, waiting: false, people: undefined });
  await ask(account, row);
  expect(await bell(account, row)).toEqual({ watching: false, waiting: false, people: [owner] });

  device.offline = true;
  await engine.queueWatching(row, true);
  await engine.queueWatching(row, false);
  // Back to what the server has: nothing to send.
  expect(await queued(account)).toEqual([]);
  await engine.queueWatching(row, true);
  await engine.queueWatching(text, true);
  expect(await bell(account, row)).toEqual({ watching: true, waiting: true, people: [owner, "Reporter"].sort() });
  expect(await bell(account, text)).toEqual({ watching: true, waiting: true, people: undefined });
  const again = await restarted(account);
  expect(await bell(again, row)).toMatchObject({ watching: true, waiting: true });
  device.offline = false;
  account.f.dropPersonalReply();
  await again.engine.sync();
  account.f.skew(60_000);
  await again.engine.sync();
  expect(account.f.personalCalls.map(({ type }) => type)).toEqual(["page.watch", "page.watch", "page.watch", "page.watch"]);
  expect(new Set(account.f.personalCalls.map(({ id }) => id)).size).toBe(2);
  expect(await queued(again)).toEqual([]);
  expect(ok(await account.web.get(`/api/pages/${row}/watch`))).toMatchObject({ watching: true, reason: "manual" });
  expect(await bell(again, row)).toMatchObject({ watching: true, waiting: false });
  expect(await bell(again, text)).toEqual({ watching: true, waiting: false, people: undefined });

  await again.engine.queueWatching(row, false);
  await again.engine.sync();
  // Being assigned, commenting and being mentioned would each switch it on for somebody who hadn't stopped.
  ok(await account.owner.patch(`${account.db}/rows/${row}`, { values: { [account.who]: [me] } }));
  await account.comment(row, `You <@${me}>`);
  ok(await account.web.post(`/api/pages/${row}/comments`, { body: "Mine" }));
  await account.wait();
  await ask(again, row);
  expect(await bell(again, row)).toEqual({ watching: false, waiting: false, people: [owner] });
});

it("names on the bell only those whom this person may know, as the browser does", async () => {
  const account = await open();
  const { app, owner, web } = account;
  const stranger = await inviteUser(app, owner, { name: "Quiet Stranger", email: "stranger@example.test", password: "stranger-password" });
  const text = await account.page("Shared");
  ok(await owner.put(`/api/pages/${text}/shares`, { userId: await stranger.id(), role: "viewer" }));
  ok(await stranger.put(`/api/pages/${text}/watch`, { watching: true }));
  await account.engine.sync();
  await account.ask(account, text);
  const { people } = ok(await web.get(`/api/pages/${text}/watch`));
  expect((await account.bell(account, text)).people).toEqual(people.map(({ name }) => name));
});

it("forgets the notices and the watchers of what this person can't open any more", async () => {
  const account = await open();
  const { engine, replica, owner, me, ask } = account;
  const row = await account.item("Hidden item", { [account.who]: [me] });
  const text = await account.page("Hidden page");
  ok(await owner.put(`/api/pages/${text}/watch`, { watching: true }));
  ok(await owner.put(`/api/pages/${row}/watch`, { watching: true }));
  await account.comment(text, `Secret <@${me}>`);
  await account.wait();
  await engine.sync();
  await follow(account.model, account.selection);
  await ask(account, text);
  await ask(account, row);
  await engine.queueWatching(text, true);
  expect((await shown(account, "open")).map(([id]) => id).sort()).toEqual([row, text].sort());
  const kept = async () => [
    ...(await replica.read("SELECT page_id FROM page_watching")).map(({ page_id }) => page_id),
    ...(await replica.read("SELECT frame FROM personal_frames WHERE kind IN ('notice', 'reminder')")).map(({ frame }) => JSON.parse(frame).pageId),
  ];
  expect((await kept()).sort()).toEqual([row, row, text, text].sort());

  ok(await owner.delete(`/api/workspaces/${account.workspaceId}/members/${me}`));
  // Whatever answers first, nothing is left once the iPad has heard.
  await engine.sync();
  await engine.sync();
  expect(await shown(account, "open")).toEqual([]);
  expect(await kept()).toEqual([]);
  expect(await account.bell(account, text)).toBeUndefined();
  expect(await account.bell(account, row)).toBeUndefined();
  // What was still to be sent is answered like a page that doesn't exist.
  const [refused] = await engine.readNotSent();
  expect(refused).toMatchObject({ reason: "no_permission", command: { type: "page.watch" } });
  await expect(ask(account, text)).resolves.toBeUndefined();
});

it.each([
  ["the server says what changed", false],
  // The server kept no point to go on from: the new copy just doesn't have the item.
  ["the database is copied anew", true],
])("forgets who watches an item that is deleted when %s, and all of a database that isn't kept here any more", async (_how, anew) => {
  const account = await open();
  const { engine, model, replica, selection } = account;
  const [gone, stays] = [await account.item("Gone"), await account.item("Stays")];
  await engine.sync();
  await follow(model, selection);
  for (const id of [gone, stays]) await account.ask(account, id);
  const kept = async () => (await replica.read("SELECT page_id FROM page_watching")).map(({ page_id }) => page_id);
  expect((await kept()).sort()).toEqual([gone, stays].sort());
  ok(await account.owner.delete(`/api/pages/${gone}`));
  if (anew) account.app.db.$client.exec("DELETE FROM mobile_database_checkpoints");
  await model.refresh(selection);
  expect(await kept()).toEqual([stays]);
  await model.unfollow(selection);
  expect(await kept()).toEqual([]);
});

it("a server without the one inbox gets nothing it doesn't know, and everything once it does", async () => {
  const account = await open();
  const { f, engine, device } = account;
  await account.item("Assigned", { [account.who]: [account.me] });
  await account.wait();
  await engine.sync();
  const ids = idsOf(await shown(account, "open"));
  expect(ids).toHaveLength(1);
  device.offline = true;
  await engine.queueNotices({ type: "notices.done", payload: { ids } });
  device.offline = false;
  const { transport } = account;
  const support = vi.spyOn(transport.personal, "support");
  const now = transport.personal.support();
  support.mockImplementation(() => ({ ...now, notices: false }));
  await engine.sync();
  expect(f.personalCalls).toEqual([]);
  expect(await queued(account)).toEqual([{ state: "not_sent", reason: "inbox_unavailable" }]);
  expect(await engine.readInbox()).toMatchObject({ complete: false, items: [] });
  support.mockRestore();
  await engine.sync();
  await engine.sync();
  expect(f.personalCalls.map(({ type }) => type)).toEqual(["notices.done"]);
  expect(idsOf(await account.browser("done"))).toEqual(ids);
  await same(account);
});

it("a view: watched and stopped without a connection, sent once, and it tells of what comes into it", async () => {
  const account = await open();
  const { engine, device, me, owner, askViews, db, selection } = account;
  const { view } = ok(await owner.post(`${db}/views`, { name: "Finished", type: "table" }));
  ok(await owner.patch(`${db}/views/${view.id}`, { config: { filters: [{ propertyId: account.status, operator: "is", value: "done" }] } }));
  const target = { id: view.id, databaseId: selection.databaseId };
  const names = async (from) => (await from.engine.readWatchedViews()).views.map(({ name }) => name);
  await engine.sync();
  await follow(account.model, selection);
  await askViews(account);
  expect(await engine.readWatchedView(target)).toEqual({ watching: false, waiting: false });

  device.offline = true;
  await engine.queueViewWatching(target, true);
  // With its name, from the copy of the database here.
  expect(await names(account)).toEqual(["Finished"]);
  const again = await restarted(account);
  expect(await again.engine.readWatchedView(target)).toEqual({ watching: true, waiting: true });
  device.offline = false;
  account.f.dropPersonalReply();
  await again.engine.sync();
  account.f.skew(60_000);
  await again.engine.sync();
  expect(account.f.personalCalls.map(({ type }) => type)).toEqual(["view.watch", "view.watch"]);
  expect(new Set(account.f.personalCalls.map(({ id }) => id)).size).toBe(1);
  expect(await queued(again)).toEqual([]);
  expect(await again.engine.readWatchedView(target)).toEqual({ watching: true, waiting: false });
  expect(ok(await account.web.get("/api/account/watched-views")).views.map(({ id }) => id)).toEqual([view.id]);
  const row = await account.item("Comes in", { [account.status]: "done" });
  await account.wait();
  await again.engine.sync();
  const { items } = await again.engine.readInbox();
  expect(items.map(({ pageId, notice }) => [pageId, notice.kind])).toEqual([[row, "entered"]]);

  // Stopped on another iPad of theirs: this one hears it when it asks.
  const other = await account.f.secondDevice(account.web.cookie);
  await other.engine.sync();
  await other.engine.askWatchedViews(() => watchedViewsOnServer(account.credentials.client, account.credentials.identity));
  expect(await names(other)).toEqual(["Finished"]);
  await other.engine.queueViewWatching(target, false);
  await other.engine.sync();
  await askViews(again);
  expect(await names(again)).toEqual([]);

  await again.engine.queueViewWatching(target, true);
  await again.engine.sync();
  await askViews(again);
  await again.engine.queueViewWatching(target, false);
  ok(await owner.delete(`/api/workspaces/${account.workspaceId}/members/${me}`));
  await again.engine.sync();
  await again.engine.sync();
  expect(await names(again)).toEqual([]);
  expect(await again.replica.read("SELECT views, answers FROM watched_views")).toEqual([{ views: null, answers: "{}" }]);
  expect(await again.engine.readWatchedView(target)).toBeUndefined();
  await askViews(again);
  expect(await names(again)).toEqual([]);
});

it("others are added to those who watch, and are told once", async () => {
  const account = await open();
  const { app, owner, engine, credentials, ask, bell } = account;
  const { client, identity } = credentials;
  const colleague = await inviteUser(app, owner, { name: "Colleague", email: "colleague@example.test", password: "colleague-password" });
  const them = await colleague.id();
  ok(await owner.put(`/api/workspaces/${account.workspaceId}/members`, { userId: them, role: "editor" }));
  const row = await account.item("Item");
  await engine.sync();
  await follow(account.model, account.selection);
  await ask(account, row);
  const offered = await addableOnServer(client, identity, row);
  expect(offered).toEqual(ok(await account.web.get(`/api/pages/${row}/watch/people`)).people);
  expect(offered.map(({ name }) => name)).toContain("Colleague");
  const add = (userId) => engine.askWatching(row, (id) => addOnServer(client, identity, id, userId), true);
  await add(them);
  // Shown at once, beside who made the item, and nothing happens when it is asked for again.
  expect(await bell(account, row)).toEqual({ watching: false, waiting: false, people: ["Admin 0", "Colleague"] });
  await add(them);
  await expect(add("nobody")).rejects.toMatchObject({ details: { status: 400 } });
  // What is known of the page stays.
  expect(await bell(account, row)).toMatchObject({ people: ["Admin 0", "Colleague"] });
  await account.wait();
  const { groups } = ok(await colleague.get("/api/notices?list=open"));
  expect(groups.flatMap(({ notices }) => notices.map(({ kind }) => kind))).toEqual(["added"]);
  // A viewer may see who watches and add nobody.
  ok(await owner.put(`/api/workspaces/${account.workspaceId}/members`, { userId: account.me, role: "viewer" }));
  await expect(addableOnServer(client, identity, row)).rejects.toMatchObject({ details: { status: 404 } });
  await expect(add(await owner.id())).rejects.toMatchObject({ details: { status: 404 } });
});

it("a newer server's kind of notice, sign and colour don't stop the rest, and are kept for the version that knows them", async () => {
  const account = await open();
  const { f, engine, replica, transport, me } = account;
  const titles = ["Escalated", "Known", "Status", "Comment"];
  const [escalated, known, moved, commented] = await Promise.all(titles.map((title) => account.item(title)));
  await account.comment(escalated, `Hello <@${me}>`);
  await account.comment(known, `Hello <@${me}>`);
  ok(await account.web.put(`/api/pages/${moved}/watch`, { watching: true }));
  ok(await account.owner.patch(`${account.db}/rows/${moved}`, { values: { [account.status]: "todo" } }));
  const thread = ok(await account.web.post(`/api/pages/${commented}/comments`, { body: "Shall we?" })).thread;
  for (const sign of ["heart", "rocket"]) ok(await account.owner.put(`/api/comments/${thread.comments[0].id}/reactions/${sign}`, {}));
  await account.wait();
  const later = {
    [escalated]: (value) => Object.assign(value, { kind: "escalated", level: { to: "Ada" } }),
    [moved]: (value) => (value.status.after.color = "teal"),
    [commented]: (value) => (value.reactions.signs.find(({ sign }) => sign === "rocket").sign = "owl"),
  };
  for (const route of ["snapshot", "changes"]) {
    const real = transport.personal[route];
    transport.personal[route] = async (...args) => {
      const { timerClock, ...answer } = await real(...args);
      for (const { frame } of answer.changes) if (frame?.kind === "notice") later[frame.pageId]?.(frame.value);
      return { ...mobilePersonalPageSchema.parse(JSON.parse(JSON.stringify(answer))), ...(timerClock && { timerClock }) };
    };
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const about = async (id) => (await engine.readInbox()).items.find(({ pageId }) => pageId === id)?.notice;
  expect((await shown(account, "open")).map(([id]) => id).sort()).toEqual([known, moved, commented].sort());
  expect((await about(moved)).status).toMatchObject({ before: null, after: { name: "todo", color: "gray" } });
  expect((await about(commented)).reactions).toEqual({ people: 1, signs: [{ sign: "heart", names: [expect.any(String)] }] });

  // What comes next still comes, in the answer that starts from all that is kept.
  await account.item("Assigned since", { [account.who]: [me] });
  await account.wait();
  f.skew(60_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await shown(account, "open")).length).toBe(4);
  const kept = async (id) => JSON.parse((await replica.read("SELECT frame FROM personal_frames WHERE kind = 'notice' AND page_id = ?", [id]))[0].frame).value;
  expect(await kept(escalated)).toMatchObject({ kind: "escalated", level: { to: "Ada" } });
  expect((await kept(moved)).status.after.color).toBe("teal");
  expect((await kept(commented)).reactions.signs.map(({ sign }) => sign).sort()).toEqual(["heart", "owl"]);

  // An update of the app knows the kind.
  NOTICE_KINDS.push("escalated");
  try {
    expect(await about(escalated)).toMatchObject({ kind: "escalated", level: { to: "Ada" } });
  } finally {
    NOTICE_KINDS.pop();
  }
});
