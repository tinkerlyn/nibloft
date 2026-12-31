/** The inbox and the bell of a device: what it is sent, what it may do, and that both are what the same person gets in the browser. */
import {
  mobileCommandResultsSchema,
  mobilePersonalPageSchema,
  noticeState,
  THIS_PAGE,
  type DeviceNotice,
  type MobilePersonalCommand,
  type MobilePersonalFrame,
  type MobilePersonalPage,
  type NoticeGroup,
  type NoticeList,
  type WatchedView,
  type WatchInfo,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTICE_WAIT } from "../src/notices.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { edit, fingerprint, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";
import { makeLeakTracker, SECRET } from "./project-leaks-data.js";

vi.setConfig({ testTimeout: 30_000 });
let app: FastifyInstance, anon: Client, boris: Client, alice: Client, carl: Client;
let space: string, tasks: string, status: string, who: string, due: string, viewId: string;
const id = { boris: "", alice: "", carl: "" };
const HOUR = 3600_000;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const option = (key: string, name: string, group: string) => ({ id: key, name, color: "red", group });

beforeEach(async () => {
  app = await makeApp();
  anon = new Client(app);
});
afterEach(async () => {
  vi.useRealTimers();
  usePartialDatabases(false);
  await app.close();
});

async function team() {
  boris = await setupAdmin(app);
  const invite = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `password-${name}`, locale: "en" });
  [alice, carl] = [await invite("Alice"), await invite("Carl")];
  Object.assign(id, { boris: await boris.id(), alice: await alice.id(), carl: await carl.id() });
  space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const userId of [id.alice, id.carl]) ok(await boris.put(`/api/workspaces/${space}/members`, { userId, role: "editor" }));
  tasks = ok(await boris.post("/api/databases", { workspaceId: space, title: "Tasks" })).database.id;
  const column = async (name: string, type: string, config = {}) =>
    ok(await boris.post(`/api/databases/${tasks}/properties`, { name, type, config })).property.id as string;
  status = await column("Status", "status", { options: [option("todo", "To do", "todo"), option("done", "Done", "done")] });
  who = await column("Assignee", "person");
  due = await column("Due", "date");
  ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status, assignee: who, due }));
  viewId = ok(await boris.post(`/api/databases/${tasks}/views`, { name: "Finished", type: "table" })).view.id;
  ok(await boris.patch(`/api/databases/${tasks}/views/${viewId}`, { config: { filters: [{ propertyId: status, operator: "is", value: "done" }] } }));
}

const row = async (title: string, values = {}, by = boris) => ok(await by.post(`/api/databases/${tasks}/rows`, { title, values })).row.id as string;
const write = async (rowId: string, values: object) => ok(await boris.patch(`/api/databases/${tasks}/rows/${rowId}`, { values }));
const comment = async (page: string, body: string, by = boris) => ok(await by.post(`/api/pages/${page}/comments`, { body })).thread.id as string;
/** Of the first comment of a thread. */
const react = async (thread: string, sign: string, by = boris, taken = false) => {
  const url = `/api/comments/${app.db.$client.prepare("SELECT id FROM comments WHERE thread_id = ? ORDER BY created_at LIMIT 1").pluck().get(thread)}/reactions/${sign}`;
  ok(await (taken ? by.delete(url) : by.put(url, {})));
};
const watch = async (page: string, watching: boolean, by: Client) => ok<WatchInfo>(await by.put(`/api/pages/${page}/watch`, { watching }));
const watchOf = async (page: string, by: Client) => ok<WatchInfo>(await by.get(`/api/pages/${page}/watch`));
const wait = async () => {
  await app.eventDelivery.idle();
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
};
const groups = async (by: Client, list: NoticeList) => ok<{ groups: NoticeGroup[] }>(await by.get(`/api/notices?list=${list}`)).groups;
const share = async (page: string, userId: string, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId, role }));

const call = (device: TokenPair, route: string, input: unknown) => anon.post(prefix + route, input, bearer(device.access_token));
type Frame<K extends MobilePersonalFrame["kind"]> = Extract<MobilePersonalFrame, { kind: K }>;

/** Reads the whole answer, as a device does. `held`: what it has already. */
async function stream(
  device: TokenPair,
  held?: { frames: MobilePersonalFrame[]; cursor: MobilePersonalPage["cursor"] },
  flags: object = { includeNotices: true },
) {
  const route = held ? "/changes" : "/snapshot";
  let frames = held ? [...held.frames] : [];
  let page = mobilePersonalPageSchema.parse(
    ok(await call(device, route, { limit: 100, ...flags, ...(held && { cursor: held.cursor, baseline: fingerprint(held.frames) }) })),
  ) as MobilePersonalPage;
  let changed = 0;
  const limited = page.limited;
  for (;;) {
    for (const change of page.changes) {
      changed++;
      if (change.op === "upsert") frames.push(change.frame);
      else {
        const mask = Buffer.from(change.mask, "base64url");
        frames = frames.filter((_, index) => !(mask[index >> 3]! & (1 << (index & 7))));
      }
    }
    if (!page.more) return { frames, cursor: page.cursor, changed, limited };
    page = ok(await call(device, route, { limit: 100, cursor: page.cursor }));
  }
}
type Held = Awaited<ReturnType<typeof stream>>;
const noticesOf = ({ frames }: Held) => frames.filter((frame): frame is Frame<"notice"> => frame.kind === "notice");
const said = (held: Held) => noticesOf(held).map(({ value }) => value);

/** What the inbox of the iPad shows, worked out from what it was sent. */
function shown(held: Held, list: NoticeList, now = Date.now()) {
  const reminders = held.frames
    .filter((frame): frame is Frame<"reminder"> => frame.kind === "reminder")
    .map(({ id, value, laterUntil }) => ({ id, kind: "reminder" as const, came: value.remindAt, read: false, laterUntil: laterUntil ?? null, doneAt: null }))
    .filter(({ came }) => Date.parse(came) <= now);
  return [...said(held).filter(({ kind, came }) => kind !== "reminder" || Date.parse(came) <= now), ...reminders].flatMap((notice) => {
    const state = noticeState(notice.kind, notice, now);
    return state.list === list ? [{ id: notice.id, unread: state.unread, at: state.at }] : [];
  });
}
const byId = <T extends { id: string }>(list: T[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
async function sameAsBrowser(held: Held, by: Client) {
  for (const list of ["open", "later", "done"] as const) {
    const browser = (await groups(by, list)).flatMap(({ notices }) => notices.map(({ id, unread, at }) => ({ id, unread, at })));
    expect(byId(shown(held, list)), list).toEqual(byId(browser));
  }
}

async function submit(device: TokenPair, held: Held, ...commands: MobilePersonalCommand[]) {
  const body = { incarnation: held.cursor.generation, commands };
  return mobileCommandResultsSchema.parse(ok(await call(device, "/commands", body))).outcomes;
}

/** Alice has one notice of every kind. */
async function everyKind() {
  const items = Object.fromEntries(
    await Promise.all(
      ["assigned", "status", "due", "assignee", "added", "comment", "entered", "mention"].map(async (name) => [name, await row(name)] as const),
    ),
  ) as Record<string, string>;
  for (const name of ["status", "due", "assignee", "comment"]) await watch(items[name]!, true, alice);
  ok(await alice.put(`/api/views/${viewId}/watch`, { watching: true }));
  await write(items.assigned!, { [who]: [id.alice] });
  await write(items.due!, { [due]: { start: "2027-02-01" } });
  await write(items.assignee!, { [who]: [id.carl] });
  ok(await boris.post(`/api/pages/${items.added}/watch/people`, { userIds: [id.alice] }));
  await comment(items.comment!, "Have a look");
  await write(items.entered!, { [status]: "done" });
  const thread = await comment(items.mention!, "First", alice);
  ok(await boris.post(`/api/comments/threads/${thread}/replies`, { body: "Answered" }));
  await comment(items.mention!, `Ping <@${id.alice}>`);
  await write(items.status!, { [status]: "todo" });
  await react(thread, "heart");
  await wait();
  const add = app.db.$client.prepare(
    "INSERT INTO reminders (id, page_id, mention_id, user_id, date, remind_at, text) VALUES (?, ?, ?, ?, '2027-01-01', ?, 'Call')",
  );
  add.run("due-now", items.status, "m1", id.alice, Date.now() - HOUR);
  add.run("due-soon", items.status, "m2", id.alice, Date.now() + HOUR);
  app.db.$client
    .prepare(
      "INSERT INTO page_mentions (id, page_id, mention_id, user_id, actor_id, excerpt, created_at) VALUES ('page-mention', ?, 'm3', ?, ?, 'See this', ?)",
    )
    .run(items.status, id.alice, id.boris, Date.now());
  return items;
}

describe("what a device is sent", () => {
  beforeEach(team);

  it("every kind of notice, as the browser shows it, in each list", async () => {
    const items = await everyKind();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    expect([...new Set(said(held).map(({ kind }) => kind))].sort()).toEqual(
      ["added", "assigned", "assignee", "comment", "due", "entered", "mention", "page_mention", "reaction", "reply", "status"].sort(),
    );
    await sameAsBrowser(held, alice);
    // The words are those of the browser too.
    const browser = new Map((await groups(alice, "open")).flatMap(({ notices }) => notices.map((notice) => [notice.id, notice])));
    for (const { at: _at, unread: _unread, laterUntil: _later, done: _done, ...words } of browser.values())
      if (words.kind !== "reminder") expect(said(held).find((one) => one.id === words.id)).toMatchObject(words);
    const [about] = noticesOf(held).filter(({ value }) => value.kind === "assigned");
    expect(about).toMatchObject({ pageId: items.assigned, value: { page: { title: "assigned", kind: "row", source: tasks } } });

    // Every list, after the browser put some of them there.
    const ids = said(held).map(({ id }) => id);
    ok(await alice.post("/api/notices/done", { ids: [...ids.slice(0, 3), "due-now"] }));
    ok(await alice.post("/api/notices/later", { ids: ids.slice(3, 5), until: new Date(Date.now() + HOUR).toISOString() }));
    ok(await alice.post("/api/notices/read", { ids: ids.slice(5, 7) }));
    held = await stream(device, held);
    await sameAsBrowser(held, alice);
    expect(shown(held, "done")).toHaveLength(4);
    expect(shown(held, "later")).toHaveLength(2);
  });

  it("only the old three kinds when it doesn't ask for more, as an older app does", async () => {
    await everyKind();
    const { frames } = await stream(await signInDevice(anon, alice), undefined, {});
    expect(frames.some(({ kind }) => kind === "notice")).toBe(false);
    expect(frames.flatMap((frame) => (frame.kind === "notification" ? [frame.value.kind] : [])).sort()).toEqual(["mention", "page_mention", "reply"]);
    expect(frames.filter(({ kind }) => kind === "reminder").every((frame) => !("source" in frame) && !("laterUntil" in frame))).toBe(true);
  });

  it("a change of anything that a notice says, and nothing when nothing changed", async () => {
    const items = await everyKind();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    const next = async () => (held = await stream(device, held)).changed;
    const about = (kind: string) => said(held).find((notice) => notice.kind === kind)!;
    expect(await next()).toBe(0);
    ok(await boris.patch(`/api/pages/${items.assigned}`, { title: "Renamed" }));
    expect([await next(), about("assigned").page.title]).toEqual([2, "Renamed"]);
    ok(await boris.patch(`/api/databases/${tasks}/views/${viewId}`, { name: "All done" }));
    expect([await next(), about("entered").views]).toEqual([2, [{ id: viewId, name: "All done" }]]);
    ok(
      await boris.patch(`/api/databases/${tasks}/properties/${status}`, {
        config: { options: [option("todo", "Waiting", "todo"), option("done", "Done", "done")] },
      }),
    );
    expect(await next()).toBe(2);
    expect(about("status").status!.after!.name).toBe("Waiting");
    app.db.$client.prepare("UPDATE users SET name = 'Bob' WHERE id = ?").run(id.boris);
    expect(await next()).toBeGreaterThan(0);
    expect(about("assigned").actorName).toBe("Bob");
    // Put off in the browser.
    ok(await alice.post("/api/notices/later", { ids: ["due-now"], until: new Date(Date.now() + HOUR).toISOString() }));
    expect(await next()).toBe(2);
    await sameAsBrowser(held, alice);
    // One that waits to be given isn't told of, nor does it move anything.
    await write(items.status!, { [status]: "done" });
    await app.eventDelivery.idle();
    const before = said(held).length;
    await next();
    expect(said(held)).toHaveLength(before);
  });

  it("the reactions that a comment still has, with who gave them", async () => {
    const page = await row("Talk");
    const thread = await comment(page, "Shall we?", alice);
    await react(thread, "heart");
    await react(thread, "heart", carl);
    await react(thread, "rocket", carl);
    await wait();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    const told = () => said(held).map(({ kind, actorName, reactions, comment }) => ({ kind, actorName, reactions, comment }));
    const signs = (...list: [string, string[]][]) => list.map(([sign, names]) => ({ sign, names }));
    const about = { kind: "reaction", comment: { threadId: thread, excerpt: "Shall we?", count: 1 } };
    expect(told()).toEqual([{ ...about, actorName: "Carl", reactions: { people: 2, signs: signs(["heart", ["Boris", "Carl"]], ["rocket", ["Carl"]]) } }]);
    // Taking one back, or giving it anew, writes nothing in the notice.
    await react(thread, "heart", carl, true);
    await react(thread, "rocket", carl, true);
    held = await stream(device, held);
    expect(told()).toEqual([{ ...about, actorName: "Boris", reactions: { people: 1, signs: signs(["heart", ["Boris"]]) } }]);
    await react(thread, "rocket", carl);
    held = await stream(device, held);
    expect(told()[0]!.reactions).toEqual({ people: 2, signs: signs(["heart", ["Boris"]], ["rocket", ["Carl"]]) });
    await sameAsBrowser(held, alice);
    await react(thread, "rocket", carl, true);
    await react(thread, "heart", boris, true);
    held = await stream(device, held);
    expect(told()).toEqual([]);
  });

  it.each([
    ["their access ends", async (page: string) => (ok(await boris.delete(`/api/workspaces/${space}/members/${id.alice}`)), page)],
    ["the page is trashed", async (page: string) => (ok(await boris.delete(`/api/pages/${page}`)), page)],
  ])("nothing any more of an item when %s", async (_when, end) => {
    const page = await row("Salaries", { [who]: [id.alice] });
    await comment(page, `Secret <@${id.alice}>`);
    await wait();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    expect(said(held)).toHaveLength(2);
    await end(page);
    held = await stream(device, held);
    expect(said(held)).toEqual([]);
    expect(JSON.stringify((await stream(device)).frames)).not.toMatch(/Salaries|Secret/);
  });

  it("nobody else's notices", async () => {
    await everyKind();
    const theirs = await stream(await signInDevice(anon, boris));
    // Only that Alice commented on an item that Boris made.
    expect(said(theirs)).toMatchObject([{ kind: "comment", actorName: "Alice" }]);
    await sameAsBrowser(theirs, boris);
    expect(said(await stream(await signInDevice(anon, carl))).map(({ kind }) => kind)).toEqual(["assigned"]);
  });

  it("starts again when a notice changes between two parts of an answer", async () => {
    await everyKind();
    const device = await signInDevice(anon, alice);
    const first = ok<MobilePersonalPage>(await call(device, "/snapshot", { limit: 2, includeNotices: true }));
    expect(first.more).toBe(true);
    // The question is asked at the start only.
    expect((await call(device, "/snapshot", { limit: 2, includeNotices: true, cursor: first.cursor })).statusCode).toBe(400);
    ok(await alice.post("/api/notices/read", {}));
    expect(ok(await call(device, "/snapshot", { limit: 2, cursor: first.cursor }), 409)).toMatchObject({ error: "personal_reset", reason: "access_changed" });
  });

  it("the latest 300, and says that there are more", async () => {
    const page = await row("Busy");
    const add = app.db.$client.prepare("INSERT INTO comment_notifications (id, user_id, comment_id, kind, created_at) VALUES (?, ?, ?, 'mention', ?)");
    const thread = await comment(page, "Start");
    const write = app.db.$client.prepare("INSERT INTO comments (id, thread_id, author_id, body, created_at) VALUES (?, ?, ?, 'Hello', ?)");
    const start = Date.now() - HOUR;
    app.db.$client.transaction(() => {
      for (let n = 0; n < 301; n++) {
        write.run(`c${n}`, thread, id.boris, start + n);
        add.run(`n${n}`, id.alice, `c${n}`, start + n);
      }
    })();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    expect(said(held)).toHaveLength(300);
    expect(said(held).some(({ id }) => id === "n0")).toBe(false);
    expect(held.limited).toEqual([{ category: "notifications", reason: "projection_limit" }]);
    ok(await alice.post("/api/notices/done", { ids: ["n300"] }));
    held = await stream(device, held);
    expect(said(held).map(({ id }) => id)).toContain("n0");
    expect(held.limited).toEqual([]);
  });
});

describe("one act in the browser moves the device's clock", () => {
  beforeEach(team);
  const start = async () => {
    await everyKind();
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    await sameAsBrowser(held, alice);
    expect((await stream(device, held)).changed).toBe(0);
    return { device, held };
  };
  const after = async ({ device, held }: Awaited<ReturnType<typeof start>>) => {
    const next = await stream(device, held);
    expect(next.changed).toBeGreaterThan(0);
    await sameAsBrowser(next, alice);
    return { device, held: next };
  };
  const one = ({ held }: { held: Held }, kind: DeviceNotice["kind"]) => said(held).find((notice) => notice.kind === kind)!.id;

  it("read, and done", async () => {
    let at = await start();
    ok(await alice.post("/api/notices/read", { ids: [one(at, "assigned")] }));
    at = await after(at);
    ok(await alice.post("/api/notices/done", { ids: [one(at, "status")] }));
    at = await after(at);
    ok(await alice.post("/api/notices/done", { ids: [one(at, "mention")] }));
    at = await after(at);
    ok(await alice.post("/api/notices/done", { ids: ["due-now"] }));
    await after(at);
  });

  it("put off, and brought back", async () => {
    let at = await start();
    const later = (id: string, until: string | null) => alice.post("/api/notices/later", { ids: [id], until });
    const until = new Date(Date.now() + HOUR).toISOString();
    for (const id of [one(at, "assigned"), "due-now"]) {
      ok(await later(id, until));
      at = await after(at);
      ok(await later(id, null));
      at = await after(at);
    }
  });

  it("given, when the device had read everything else", async () => {
    const at = await start();
    const page = app.db.$client.prepare("SELECT id FROM pages WHERE title = 'comment'").pluck().get() as string;
    await comment(page, "Another");
    await app.eventDelivery.idle();
    const held = await stream(at.device, at.held);
    await wait();
    await after({ device: at.device, held });
  });
});

describe("a person who reads one project of a database", () => {
  it("is sent what they may know, and by what they reach the item", async () => {
    const tr = await makeLeakTracker(app);
    await tr.followProjects();
    const owner = tr.client.O;
    const add = async (name: string, project: string) =>
      ok(await owner.post(`/api/databases/${tr.page.items}/rows`, { title: name, values: { [tr.column.project]: [project] } })).row.id as string;
    const item = await add("Item", tr.page.a);
    ok(await tr.client.E.put(`/api/pages/${item}/watch`, { watching: true }));
    await comment(item, "Have a look", owner);
    await wait();
    const device = await signInDevice(anon, tr.client.E);
    let held = await stream(device);
    expect(noticesOf(held)).toMatchObject([
      { pageId: item, value: { kind: "comment", page: { title: "Item", databaseId: tr.page.items, source: tr.page.a } } },
    ]);
    await sameAsBrowser(held, tr.client.E);
    // Moved out of their project.
    ok(await owner.patch(`/api/databases/${tr.page.items}/rows/${item}`, { title: `${SECRET} now`, values: { [tr.column.project]: [tr.page.b] } }));
    held = await stream(device, held);
    expect(said(held)).toEqual([]);
    expect(JSON.stringify(held.frames)).not.toContain(SECRET);
  });
});

describe("what a device does with notices", () => {
  beforeEach(team);
  const one = (held: Held, kind: DeviceNotice["kind"]) => said(held).find((notice) => notice.kind === kind)!.id;

  it("reads, does and puts off, as the browser would, and once when it is sent twice", async () => {
    await everyKind();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    const until = new Date(Date.now() + HOUR).toISOString();
    const commands = [
      edit("notices.read", { id: "notices", ids: [one(held, "assigned"), one(held, "mention")] }),
      edit("notices.done", { id: "notices", ids: [one(held, "status"), one(held, "reply"), "due-now"] }),
      edit("notices.later", { id: "notices", ids: [one(held, "comment"), one(held, "page_mention")], until }),
    ];
    const first = await submit(device, held, ...commands);
    expect(first.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "applied"]);
    // The answer was lost, and meanwhile they went on in the browser.
    ok(await alice.post("/api/notices/later", { ids: [one(held, "comment")], until: null }));
    expect(await submit(device, held, ...commands)).toEqual(first);
    held = await stream(device, held);
    await sameAsBrowser(held, alice);
    expect(
      shown(held, "done")
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["due-now", one(held, "status"), one(held, "reply")].sort());
    expect(shown(held, "later")).toMatchObject([{ id: "page-mention" }]);
    const back = edit("notices.later", { id: "notices", ids: ["page-mention"], until: null });
    await submit(device, held, back);
    expect(shown(await stream(device, held), "later")).toEqual([]);
  });

  it("changes nothing of somebody else's, and doesn't say that it is there", async () => {
    await everyKind();
    const own = await signInDevice(anon, alice);
    const held = await stream(own);
    const device = await signInDevice(anon, carl);
    const theirs = await stream(device);
    const ids = [...said(held).map(({ id }) => id), "due-now"];
    const until = new Date(Date.now() + HOUR).toISOString();
    for (const command of [
      edit("notices.read", { id: "notices", ids }),
      edit("notices.done", { id: "notices", ids }),
      edit("notices.later", { id: "notices", ids, until }),
    ]) {
      const [answer] = await submit(device, theirs, command);
      const [nothing] = await submit(device, theirs, {
        ...command,
        id: uuidAt(),
        payload: { ...command.payload, ids: ["no-such-notice"] },
      } as MobilePersonalCommand);
      const { id: _a, ...real } = answer!;
      const { id: _b, ...none } = nothing!;
      expect(real).toEqual(none);
      expect(real.outcome).toBe("applied");
    }
    expect((await stream(own, held)).changed).toBe(0);
  });

  it("an old command leaves alone what came back or came due after it", async () => {
    await everyKind();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    const mention = one(held, "mention");
    const at = Date.now() - 60_000;
    // Put off in the browser, and back since half a minute.
    app.db.$client.prepare("UPDATE comment_notifications SET read_at = ?, later_until = ? WHERE id = ?").run(at - 1000, at + 30_000, mention);
    app.db.$client.prepare("UPDATE reminders SET remind_at = ? WHERE id = 'due-soon'").run(at + 30_000);
    await submit(
      device,
      held,
      edit("notices.read", { id: "notices", ids: [mention] }, {}, uuidAt(at)),
      edit("notices.done", { id: "notices", ids: ["due-soon"] }, {}, uuidAt(at)),
    );
    held = await stream(device, held);
    expect(shown(held, "open")).toContainEqual(expect.objectContaining({ id: mention, unread: true }));
    expect(shown(held, "open").map(({ id }) => id)).toContain("due-soon");
    // A clock that is ahead counts as now.
    await submit(device, held, edit("notices.read", { id: "notices", ids: [mention] }, {}, uuidAt(Date.now() + 30_000)));
    const read = app.db.$client.prepare("SELECT read_at FROM comment_notifications WHERE id = ?").pluck().get(mention) as number;
    expect(read).toBeLessThanOrEqual(Date.now());
  });

  it('an old "later" doesn\'t undo what was decided since', async () => {
    await everyKind();
    const device = await signInDevice(anon, alice);
    let held = await stream(device);
    const [again, back, read, open, untouched] = (["comment", "mention", "page_mention", "assigned", "status"] as const).map((kind) => one(held, kind));
    const at = Date.now() - HOUR / 2;
    const iso = (ms: number) => new Date(ms).toISOString();
    const later = (ids: string[], until: string | null, by = alice) => by.post("/api/notices/later", { ids, until });
    const tomorrow = iso(Date.now() + 24 * HOUR);
    const send = (until: string | null, ...ids: string[]) => submit(device, held, edit("notices.later", { id: "notices", ids, until }, {}, uuidAt(at)));

    // Read before the tap. Decided in the browser after it, before it arrives.
    app.db.$client.prepare("UPDATE notifications SET read_at = ? WHERE id = ?").run(at - 60_000, again);
    ok(await later([again!, back!], tomorrow));
    ok(await later([back!], null));
    ok(await alice.post("/api/notices/read", { ids: [read!, open!] }));
    // Its time has passed on the way: only what nobody touched since comes back with it.
    await send(iso(at + 60_000), again!, back!, read!, untouched!);
    held = await stream(device, held);
    await sameAsBrowser(held, alice);
    expect(shown(held, "later")).toMatchObject([{ id: again, at: expect.any(String) }]);
    expect(said(held).find(({ id }) => id === again)!.laterUntil).toBe(tomorrow);
    const unread = shown(held, "open").flatMap(({ id, unread }) => (unread ? [id] : []));
    expect(unread).toContain(untouched);
    for (const id of [back, read]) expect(unread).not.toContain(id);

    // One that a list only showed meanwhile is still put off until a time to come. One put off anew isn't.
    const evening = iso(Date.now() + HOUR);
    await send(evening, open!, again!);
    held = await stream(device, held);
    const until = (id: string) => said(held).find((notice) => notice.id === id)!.laterUntil;
    expect([until(open!), until(again!)]).toEqual([evening, tomorrow]);
    // Nor is one brought back by an older tap.
    await send(null, again!);
    held = await stream(device, held);
    expect(until(again!)).toBe(tomorrow);
    await sameAsBrowser(held, alice);
  });

  it("refuses a base, which means nothing here", async () => {
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    const command = edit("notices.read", { id: "notices", ids: ["x"] }, { read: `1.1.${"a".repeat(64)}.${"b".repeat(64)}` });
    expect((await submit(device, held, command))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  });
});

describe("the bell", () => {
  beforeEach(team);
  const bell = (page: string, watching: boolean, at?: number) => edit("page.watch", { id: page, watching }, {}, uuidAt(at));
  const ask = (device: TokenPair, page: string) => anon.request("GET", `/api/pages/${page}/watch`, undefined, bearer(device.access_token));

  it("answers and does for everybody what the browser does", async () => {
    const page = await row("Plan");
    const alone = await row("Alone");
    const trashed = await row("Trashed");
    const plain = await boris.createPage(space, "Plain page");
    const elsewhere = await boris.createPage(await boris.personalWorkspace(), "Elsewhere");
    await watch(page, true, boris);
    ok(await boris.delete(`/api/pages/${trashed}`));
    const invite = async (name: string, role?: string, on = page) => {
      const user = await inviteUser(app, boris, { name, email: `${name}@example.com`, password: `password-${name}`, locale: "en" });
      if (role) await share(on, await user.id(), role);
      return user;
    };
    const guest = await invite("Guest", "commenter", alone);
    app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
    const left = await invite("Left", "editor");
    const people: [string, Client, string[]][] = [
      ["stranger", await invite("Stranger"), []],
      ["viewer", await invite("Viewer", "viewer"), [page]],
      ["commenter", await invite("Commenter", "commenter"), [page]],
      ["editor", await invite("Editor", "editor"), [page]],
      ["member", carl, [page, alone, plain]],
      ["guest", guest, [alone]],
      ["left", left, []],
    ];
    for (const [name, browser, opens] of people) {
      const device = await signInDevice(anon, browser);
      const held = await stream(device);
      if (name === "left") ok(await boris.delete(`/api/pages/${page}/shares/${await left.id()}`));
      const missing = await ask(device, "no-such-page");
      const [refused] = await submit(device, held, bell("no-such-page", true));
      for (const target of [page, alone, plain, trashed, elsewhere]) {
        const label = `${name} ${target}`;
        const [answer, web] = [await ask(device, target), await browser.get(`/api/pages/${target}/watch`)];
        expect(answer.statusCode, label).toBe(web.statusCode);
        expect(answer.json(), label).toEqual(web.json());
        const [outcome] = await submit(device, held, bell(target, true));
        if (opens.includes(target)) {
          expect(outcome, label).toMatchObject({ outcome: "applied", target: { fields: { watching: { value: true } } } });
          expect((await watchOf(target, browser)).watching, label).toBe(true);
        } else {
          // As if it didn't exist.
          expect([answer.statusCode, answer.body], label).toEqual([missing.statusCode, missing.body]);
          expect({ ...outcome, id: "" }, label).toEqual({ ...refused, id: "" });
          expect(outcome).toMatchObject({ outcome: "refused", reason: "no_permission" });
          const theirs = app.db.$client.prepare("SELECT count(*) FROM page_watches WHERE page_id = ? AND user_id = ?").pluck();
          expect(theirs.get(target, await browser.id()), label).toBe(0);
        }
      }
    }
  });

  it("names only the watchers whom the reader may know", async () => {
    const page = await row("Plan");
    const guest = await inviteUser(app, boris, { name: "Guest", email: "guest@example.com", password: "password-guest", locale: "en" });
    app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
    await share(page, await guest.id(), "commenter");
    await watch(page, true, boris);
    await watch(page, true, carl);
    const answer = await ask(await signInDevice(anon, guest), page);
    expect(answer.json()).toEqual((await guest.get(`/api/pages/${page}/watch`)).json());
    ok(await boris.delete(`/api/workspaces/${space}/members/${id.carl}`));
    expect((await ask(await signInDevice(anon, alice), page)).body).not.toContain("Carl");
  });

  it("doesn't watch a database, of which the views are watched", async () => {
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    expect((await submit(device, held, bell(tasks, true)))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
    expect((await ask(device, tasks)).statusCode).toBe(400);
  });

  it("off stays off, and what was decided last counts, whichever arrives last", async () => {
    const page = await row("Plan");
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    const state = async () => (await watchOf(page, alice)).watching;
    const at = Date.now() - 60_000;
    // They began to watch by commenting, after they had turned it off without a connection.
    await comment(page, "Mine", alice);
    expect(await state()).toBe(true);
    await submit(device, held, bell(page, false, at));
    expect(await state()).toBe(false);
    await comment(page, "Mine again", alice);
    await comment(page, `Ping <@${id.alice}>`);
    await write(page, { [who]: [id.alice] });
    expect(await state()).toBe(false);
    // In the browser, later than what the device sends now.
    await watch(page, true, alice);
    const [late] = await submit(device, held, bell(page, false, at + 1000));
    expect(late).toMatchObject({ outcome: "applied", target: { fields: { watching: { value: true } } } });
    expect(await state()).toBe(true);
    const twice = bell(page, false);
    // A backup from before this has to be noticed, though no frame says who watches.
    const clock = () => app.db.$client.prepare<[], number>("SELECT seq FROM mobile_personal_clock").pluck().get()!;
    const before = clock();
    const first = await submit(device, held, twice);
    expect(clock()).toBeGreaterThan(before);
    expect(await submit(device, held, twice)).toEqual(first);
    expect(await state()).toBe(false);
  });

  it("stopped offline, it doesn't undo that somebody added this person later", async () => {
    const page = await row("Plan");
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    const state = async () => (await watchOf(page, alice)).watching;
    ok(await boris.post(`/api/pages/${page}/watch/people`, { userIds: [id.alice] }));
    await submit(device, held, bell(page, false, Date.now() - HOUR));
    expect(await state()).toBe(true);
    await submit(device, held, bell(page, false, Date.now() + 1000));
    expect(await state()).toBe(false);
  });

  it("has the request limit of a device's content", async () => {
    const page = await row("Plan");
    const device = await signInDevice(anon, alice);
    // The limit is for a minute of the clock, which mustn't end in between.
    vi.useFakeTimers({ toFake: ["Date"], now: Math.floor(Date.now() / 60_000) * 60_000 + 1000 });
    for (let n = 0; n < 120; n++) ok(await ask(device, page));
    const refused = await ask(device, page);
    expect([refused.statusCode, refused.headers["retry-after"]]).toEqual([429, "59"]);
    ok(await alice.get(`/api/pages/${page}/watch`));
  });

  it("a saved answer is given only to whoever can still read the page", async () => {
    const page = await row("Plan");
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    const command = bell(page, true);
    await submit(device, held, command);
    ok(await boris.delete(`/api/workspaces/${space}/members/${id.alice}`));
    expect((await submit(device, held, command))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  });

  it("only with the device's own session", async () => {
    const page = await row("Plan");
    expect((await anon.get(`/api/pages/${page}/watch`)).statusCode).toBe(401);
    const device = await signInDevice(anon, alice);
    // Changing it is a command; the route of the browser stays closed.
    expect((await anon.request("PUT", `/api/pages/${page}/watch`, { watching: true }, bearer(device.access_token))).statusCode).toBeGreaterThanOrEqual(400);
    expect((await watchOf(page, alice)).watching).toBe(false);
  });
});

describe("the views one watches", () => {
  beforeEach(team);
  const command = (view: string, watching: boolean, databaseId = tasks, at?: number) => edit("view.watch", { id: view, databaseId, watching }, {}, uuidAt(at));
  const ask = (device: TokenPair) => anon.request("GET", "/api/account/watched-views", undefined, bearer(device.access_token));
  const lines = (view: string, userId: string) =>
    app.db.$client.prepare("SELECT count(*) FROM view_watches WHERE view_id = ? AND user_id = ?").pluck().get(view, userId);

  it("answers and does for everybody what the browser does", async () => {
    const page = await row("Plan");
    const other = ok(await boris.post("/api/databases", { workspaceId: space, title: "Other" })).database.id as string;
    const invite = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `password-${name}`, locale: "en" });
    const shared = async (name: string, role: string, on = tasks) => {
      const user = await invite(name);
      await share(on, await user.id(), role);
      return user;
    };
    const guest = await shared("Guest", "editor", page);
    app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
    const left = await shared("Left", "editor");
    const people: [string, Client, boolean][] = [
      ["stranger", await invite("Stranger"), false],
      ["viewer", await shared("Viewer", "viewer"), true],
      ["commenter", await shared("Commenter", "commenter"), true],
      ["editor", await shared("Editor", "editor"), true],
      ["member", carl, true],
      // Of the database they have one item only, and none of its views.
      ["guest", guest, false],
      ["left", left, false],
    ];
    for (const [name, browser, may] of people) {
      const device = await signInDevice(anon, browser);
      const held = await stream(device);
      if (name === "left") ok(await boris.delete(`/api/pages/${tasks}/shares/${await left.id()}`));
      const userId = await browser.id();
      const [missing] = await submit(device, held, command("no-such-view", true));
      expect(missing).toMatchObject({ outcome: "refused", reason: "no_permission" });
      const [outcome] = await submit(device, held, command(viewId, true));
      if (may) {
        expect(outcome, name).toMatchObject({ outcome: "applied", target: { fields: { watching: { value: true } } } });
        expect(lines(viewId, userId), name).toBe(1);
      } else {
        // As if it didn't exist.
        expect({ ...outcome, id: "" }, name).toEqual({ ...missing, id: "" });
        expect(lines(viewId, userId), name).toBe(0);
      }
      const web = ok<{ views: WatchedView[] }>(await browser.get("/api/account/watched-views"));
      expect(ok(await ask(device)), name).toEqual(web);
      expect(
        web.views.map(({ id }) => id),
        name,
      ).toEqual(may ? [viewId] : []);
      // The id of another database says no more than one that isn't there.
      const [mismatch] = await submit(device, held, command(viewId, true, other));
      expect({ ...mismatch, id: "" }, name).toEqual({ ...missing, id: "" });
    }
    // In the trash there is nothing to watch.
    ok(await boris.delete(`/api/pages/${tasks}`));
    const device = await signInDevice(anon, carl);
    const held = await stream(device);
    expect((await submit(device, held, command(viewId, true)))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
    expect(ok(await ask(device))).toEqual({ views: [] });
  });

  it("tells of an item that comes into a view watched on the iPad, and not after stopping", async () => {
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    await submit(device, held, command(viewId, true));
    const first = await row("First");
    await write(first, { [status]: "done" });
    await wait();
    const next = await stream(device, held);
    expect(said(next)).toMatchObject([{ kind: "entered", page: { title: "First" } }]);
    const stop = command(viewId, false);
    const answers = await submit(device, next, stop);
    expect(answers).toMatchObject([{ outcome: "applied", target: { fields: { watching: { value: false } } } }]);
    expect(await submit(device, next, stop)).toEqual(answers);
    await write(await row("Second"), { [status]: "done" });
    await wait();
    expect(said(await stream(device, next))).toHaveLength(1);
  });

  it("stops without a right, says so of any view, and leaves alone what somebody chose later", async () => {
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    const at = Date.now() - 60_000;
    ok(await alice.put(`/api/views/${viewId}/watch`, { watching: true }));
    const [late] = await submit(device, held, command(viewId, false, tasks, at));
    expect(late).toMatchObject({ outcome: "applied", target: { fields: { watching: { value: true } } } });
    ok(await boris.delete(`/api/workspaces/${space}/members/${id.alice}`));
    const answers = await submit(device, held, command(viewId, false), command("no-such-view", false));
    const plain = answers.map((answer) => JSON.stringify({ ...answer, id: "" }).replaceAll(viewId, "no-such-view"));
    expect(answers[0]).toMatchObject({ outcome: "applied" });
    expect(plain[0]!.replace(/"revision":"[^"]*"/g, "")).toBe(plain[1]!.replace(/"revision":"[^"]*"/g, ""));
    expect(lines(viewId, id.alice)).toBe(0);
    // Nobody else's.
    expect(lines(viewId, id.boris)).toBe(0);
    ok(await boris.put(`/api/views/${viewId}/watch`, { watching: true }));
    await submit(device, held, command(viewId, false));
    expect(lines(viewId, id.boris)).toBe(1);
  });

  it("doesn't watch a view that needs the page it is shown on, and takes no base", async () => {
    const relation = ok(await boris.post(`/api/databases/${tasks}/properties`, { name: "Of", type: "relation", config: { databaseId: tasks } })).property.id;
    const page = ok(await boris.post("/api/pages", { workspaceId: space, title: "Board" })).page.id;
    const config = { filters: [{ propertyId: relation, operator: "contains", rowIds: [THIS_PAGE] }] };
    const here = ok(await boris.post(`/api/databases/${tasks}/views`, { name: "Here", type: "table", owner: { pageId: page, blockId: "block" } })).view.id;
    ok(await boris.patch(`/api/databases/${tasks}/views/${here}`, { config }));
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    expect((await submit(device, held, command(here, true)))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
    const based = edit(
      "view.watch",
      { id: viewId, databaseId: tasks, watching: false },
      { watching: "1.0." + "a".repeat(64) + "." + "b".repeat(64) },
      uuidAt(),
    );
    const response = await call(device, "/commands", { incarnation: held.cursor.generation, commands: [based] });
    expect(response.statusCode === 400 || response.json().outcomes[0].outcome === "refused").toBe(true);
  });

  it("gives a saved answer only to whoever can still open the view, and is noticed after a restored backup", async () => {
    const device = await signInDevice(anon, alice);
    const held = await stream(device);
    const clock = () => app.db.$client.prepare<[], number>("SELECT seq FROM mobile_personal_clock").pluck().get()!;
    const before = clock();
    const start = command(viewId, true);
    await submit(device, held, start);
    expect(clock()).toBeGreaterThan(before);
    ok(await boris.delete(`/api/workspaces/${space}/members/${id.alice}`));
    expect((await submit(device, held, start))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
    expect(ok(await ask(device))).toEqual({ views: [] });
    expect((await anon.get("/api/account/watched-views")).statusCode).toBe(401);
    // Changing it is a command; the route of the browser stays closed.
    expect((await anon.request("PUT", `/api/views/${viewId}/watch`, { watching: true }, bearer(device.access_token))).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("adding people from a device", () => {
  beforeEach(team);
  const people = (device: TokenPair, page: string) => anon.request("GET", `/api/pages/${page}/watch/people`, undefined, bearer(device.access_token));
  const add = (device: TokenPair, page: string, ...userIds: string[]) =>
    anon.request("POST", `/api/pages/${page}/watch/people`, { userIds }, bearer(device.access_token));

  it("offers and does for everybody what the browser does", async () => {
    const page = await row("Plan");
    const alone = await row("Alone");
    const trashed = await row("Trashed");
    const elsewhere = await boris.createPage(await boris.personalWorkspace(), "Elsewhere");
    ok(await boris.delete(`/api/pages/${trashed}`));
    const invite = async (name: string, role?: string, on = page) => {
      const user = await inviteUser(app, boris, { name, email: `${name}@example.com`, password: `password-${name}`, locale: "en" });
      if (role) await share(on, await user.id(), role);
      return user;
    };
    const guest = await invite("Guest", "commenter", alone);
    app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
    const left = await invite("Left", "editor");
    const cast: [string, Client, string[]][] = [
      ["stranger", await invite("Stranger"), []],
      ["viewer", await invite("Viewer", "viewer"), []],
      ["commenter", await invite("Commenter", "commenter"), [page]],
      ["editor", await invite("Editor", "editor"), [page]],
      ["member", carl, [page, alone]],
      ["guest", guest, [alone]],
      ["left", left, []],
    ];
    for (const [name, browser, may] of cast) {
      const device = await signInDevice(anon, browser);
      if (name === "left") ok(await boris.delete(`/api/pages/${page}/shares/${await left.id()}`));
      const missing = await people(device, "no-such-page");
      expect(missing.statusCode).toBe(404);
      for (const target of [page, alone, trashed, elsewhere]) {
        const label = `${name} ${target}`;
        const [answer, web] = [await people(device, target), await browser.get(`/api/pages/${target}/watch/people`)];
        expect([answer.statusCode, answer.json()], label).toEqual([web.statusCode, web.json()]);
        await watch(page, false, alice);
        const added = await add(device, target, id.alice);
        if (may.includes(target)) {
          const offered = answer.json().people.some((one: { id: string }) => one.id === id.alice);
          expect(added.statusCode, label).toBe(offered ? 200 : 400);
          if (offered) expect(added.json(), label).toEqual(await watchOf(target, browser));
          expect((await watchOf(target, alice)).watching, label).toBe(offered);
          await watch(target, false, alice);
        } else {
          // As if it didn't exist.
          expect([answer.statusCode, answer.body], label).toEqual([missing.statusCode, missing.body]);
          expect([added.statusCode, added.body], label).toEqual([missing.statusCode, missing.body]);
        }
      }
    }
    expect((await anon.get(`/api/pages/${page}/watch/people`)).statusCode).toBe(401);
  });

  it("tells them once, also when it is sent again after a lost answer, and they can stop on the iPad", async () => {
    const page = await row("Plan");
    const [mine, theirs] = [await signInDevice(anon, carl), await signInDevice(anon, alice)];
    for (let time = 0; time < 2; time++) expect(ok<WatchInfo>(await add(mine, page, id.alice)).people.map(({ name }) => name)).toEqual(["Alice", "Boris"]);
    await wait();
    const held = await stream(theirs);
    expect(said(held)).toMatchObject([{ kind: "added", actorName: "Carl" }]);
    await submit(theirs, held, edit("page.watch", { id: page, watching: false }, {}, uuidAt()));
    expect((await watchOf(page, alice)).watching).toBe(false);
  });

  it("answers alike for somebody unknown, somebody who can't read the page and nobody", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Mine");
    const device = await signInDevice(anon, boris);
    const answers = await Promise.all([add(device, page, id.carl), add(device, page, "nobody")]);
    expect(answers.map(({ statusCode, body }) => [statusCode, body])).toEqual([0, 1].map(() => [400, answers[0]!.body]));
    expect(answers[0]!.json()).toMatchObject({ error: "not_addable" });
  });
});
