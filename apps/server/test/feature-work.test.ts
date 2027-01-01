/** What a feature for spaces does by itself: handlers of events, jobs and timers (feature-work.ts). Its notices: feature-notices.test.ts. */
import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb, type DbLike } from "../src/db/index.js";
import { createEventDelivery, DeliveryError, MAX_ATTEMPTS } from "../src/event-delivery.js";
import { announceEvent, giveUpOutsideDeliveries } from "../src/event-handlers.js";
import { createFeatureTimers, type JobAbout } from "../src/feature-work.js";
import { patchPolicy } from "../src/policy.js";
import type { SpaceFeature } from "../src/space-features.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { makeProbeApp, type Calls } from "./space-feature-fixture.js";

vi.setConfig({ testTimeout: 30_000 });
const MINUTE = 60_000;
let app: FastifyInstance;
let calls: Calls & { jobs: [string, unknown][] };
/** Owns both spaces. The probe is on in A only. */
let boris: Client;
let a: string;
let b: string;
let inA: Items;
let inB: Items;
const folders: string[] = [];

interface Items {
  database: string;
  type: string;
  estimate: string;
  note: string;
  row: string;
}

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const raw = () => app.db.$client;
const space = async (name: string) => ok(await boris.post("/api/workspaces", { name })).workspace.id as string;
const turn = async (id: string, enabled: boolean) => ok(await boris.patch(`/api/workspaces/${id}/features/probe`, { enabled }));
const idle = () => app.eventDelivery.idle();
/** Lets the wait after a failure, or the time of an attempt that a stop left behind, be over. */
const later = () => raw().prepare("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'").run();
const lines = (handler = "%") =>
  raw().prepare("SELECT handler, state, attempts, error, space FROM event_deliveries WHERE handler LIKE ? ORDER BY id").all(handler) as Record<
    string,
    unknown
  >[];
const count = (table: string) => raw().prepare(`SELECT count(*) FROM ${table}`).pluck().get();
const listed = async () => ok(await boris.get("/api/admin/event-deliveries")).deliveries as { id: number; handler: string; error: string; attempts: number }[];
const edit = async ({ database, row }: Items, values: Record<string, unknown>) => ok(await boris.patch(`/api/databases/${database}/rows/${row}`, { values }));
const job = (about: JobAbout, input: unknown = null, options?: { order?: string }, name = "probe-job") =>
  app.db.transaction((tx) => app.spaceFeatures.startJob(tx, "probe", name, input, about, options));
const quiet = () => [vi.spyOn(app.log, "warn").mockImplementation(() => undefined), vi.spyOn(app.log, "error").mockImplementation(() => undefined)];
/** All the attempts there are. */
const giveUp = async () => {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    later();
    await idle();
  }
};
const due = (id = a) => raw().prepare("UPDATE feature_timers SET next_at = 0 WHERE workspace_id = ?").run(id);
const tick = async (now?: number) => {
  await app.spaceFeatures.timers.tick(now);
  await idle();
};
/** What the policy of the whole server says. `version`: of what it said before. */
const allowed = (plugins: boolean, version = 0) => patchPolicy(app.db, { kind: "instance" }, version, { features: { plugins } });
/** Something that hangs until it is let go. */
function gate() {
  let open = () => undefined as void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

async function items(id: string): Promise<Items> {
  const database = ok(await boris.post("/api/databases", { workspaceId: id, title: "Items" })).database.id;
  const column = async (name: string, type: string, config = {}) =>
    ok(await boris.post(`/api/databases/${database}/properties`, { name, type, config })).property.id as string;
  const means = async (property: string, meaning: string) =>
    ok(await boris.put(`/api/databases/${database}/properties/${property}/meaning`, { meaning: [meaning] }));
  const options = ["bug", "feature"].map((name) => ({ id: name, name }));
  const [type, estimate, note] = [await column("Type", "select", { options }), await column("Estimate", "number"), await column("Note", "text")];
  await means(type, "tracker.type");
  await means(estimate, "tracker.estimate");
  return { database, type, estimate, note, row: ok(await boris.post(`/api/databases/${database}/rows`, { title: "An item" })).row.id };
}

/** The server with the probe, and the person. `seconds`: for an attempt of the job and the timer. */
async function begin(seconds?: number, file?: string) {
  calls = { routes: [], rounds: [], delivered: [], jobs: [], seconds };
  app = await makeProbeApp(calls, undefined, undefined, undefined, { db: file ? openDb(file) : undefined });
}
async function fill() {
  boris = await setupAdmin(app);
  ok(await boris.patch("/api/admin/plugins/probe", { enabled: true }));
  [a, b] = [await space("A"), await space("B")];
  [inA, inB] = [await items(a), await items(b)];
  await turn(a, true);
}
/** The file of a server, which is then started again from a copy: as if the power had gone at this moment. */
const onFile = () => {
  const dir = makeTestTempDir("nibloft-feature-work-");
  folders.push(dir);
  return path.join(dir, "nibloft.db");
};
async function startAgain(file: string) {
  const copy = path.join(path.dirname(file), `after-${folders.length}-${Date.now()}.db`);
  raw().exec(`VACUUM INTO '${copy}'`);
  vi.spyOn(app.eventDelivery, "stop").mockResolvedValue(undefined);
  await app.close();
  raw().close();
  await begin(undefined, copy);
  boris = new Client(app);
  ok(await boris.post("/api/auth/login", { email: "boris@example.com", password: "motdepasse-admin" }));
}

beforeEach(async () => {
  await begin();
  await fill();
});
afterEach(async () => {
  await app.close();
  for (const folder of folders.splice(0)) removeTestTempDirSync(folder);
});

describe("a handler", () => {
  it("is told of the columns it named and of what happens to the item as a whole, and of nothing else", async () => {
    await edit(inA, { [inA.note]: "not wanted" });
    await edit(inA, { [inA.estimate]: 3 });
    await edit(inA, { [inA.type]: "bug" });
    const other = ok(await boris.post(`/api/databases/${inA.database}/rows`, { title: "New" })).row.id;
    ok(await boris.delete(`/api/pages/${other}`));
    await idle();
    expect(calls.delivered.map(({ event }) => [event.kind, event.pageId])).toEqual([
      ["row.changed", inA.row],
      ["row.created", other],
      ["row.trashed", other],
    ]);
    const [changed] = calls.delivered;
    // Which columns these are, and the value it asked to be kept: as it was then.
    expect(changed!.decision).toEqual({ columns: { "tracker.type": inA.type, "tracker.estimate": inA.estimate }, content: null });
    expect(changed!.unfiltered()).toMatchObject({ snapshot: { [inA.estimate]: 3 }, cells: { [inA.type]: expect.anything() } });
  });

  it("hears nothing of a database without such a column, nor of one where it was taken away", async () => {
    const plain = ok(await boris.post("/api/databases", { workspaceId: a, title: "Plain" })).database.id;
    ok(await boris.post(`/api/databases/${plain}/rows`, { title: "An item" }));
    ok(await boris.put(`/api/databases/${inA.database}/properties/${inA.type}/meaning`, { meaning: [] }));
    await edit(inA, { [inA.type]: "bug" });
    expect(count("events")).toBe(0);
  });

  it("only the kinds of changes it asked for", async () => {
    await app.close();
    const wants = { rows: { columns: ["tracker.type"], kinds: ["row.created"] } } as const;
    const got: string[] = [];
    app = await makeProbeApp(calls, undefined, undefined, undefined, {
      change: (feature) => ({
        ...feature,
        handlers: () => [{ name: "probe-new", label: () => "New", reach: "inside", wants, deliver: ({ event }) => void got.push(event.kind) }],
      }),
    });
    await fill();
    got.length = 0;
    await edit(inA, { [inA.type]: "bug" });
    ok(await boris.post(`/api/databases/${inA.database}/rows`, { title: "New" }));
    await idle();
    expect(got).toEqual(["row.created"]);
  });

  it("of what is about no page: what is said to be of a space, there only; else nothing", async () => {
    const say = (about: { workspaceId?: string; pageId?: string }, kind = "probe.happened") =>
      app.db.transaction((tx) => announceEvent(tx, { kind, content: { n: 1 }, ...about }));
    expect([say({ workspaceId: a }), say({ workspaceId: b }), say({}), say({ workspaceId: a }, "something.else")]).toEqual([true, false, false, false]);
    await idle();
    expect(calls.delivered.map(({ event, decision }) => [event.pageId, event.workspaceId, decision.content])).toEqual([[null, a, { n: 1 }]]);
    // With a page, its space is the one that counts, as it can move.
    expect(say({ pageId: inA.row, workspaceId: b })).toBe(true);
    expect(raw().prepare("SELECT page_id, workspace_id FROM events ORDER BY id DESC").raw().get()).toEqual([inA.row, null]);
  });

  it("that always fails is tried ten times and then listed with the reason, while others and other spaces go on", async () => {
    quiet();
    await turn(b, true);
    calls.deliver = (_, { workspaceId }) => {
      if (workspaceId === a) throw new DeliveryError("The repository doesn't answer");
    };
    await edit(inA, { [inA.type]: "bug" });
    await edit(inA, { [inA.type]: "feature" });
    await edit(inB, { [inB.type]: "bug" });
    app.db.transaction((tx) => announceEvent(tx, { kind: "probe.happened", pageId: inA.row, content: null }));
    await idle();
    expect(lines().map(({ space, state, attempts }) => [space, state, attempts])).toEqual([
      [a, "waiting", 1],
      // After the one before it, as both are about one item.
      [a, "waiting", 0],
      [b, "done", 1],
      [a, "done", 1],
    ]);
    expect(await listed()).toEqual([]);
    await giveUp();
    await giveUp();
    expect((await listed()).map(({ handler, error, attempts }) => [handler, error, attempts])).toEqual(
      Array(2).fill(["Probe", "The repository doesn't answer", MAX_ATTEMPTS]),
    );
  });

  it("after a policy forbids the feature: what waits is not delivered, and nobody is told that it failed", async () => {
    quiet();
    calls.deliver = () => {
      throw new Error("not now");
    };
    await edit(inA, { [inA.type]: "bug" });
    await idle();
    allowed(false);
    calls.delivered.length = 0;
    later();
    await idle();
    expect([calls.delivered.length, lines().map(({ state }) => state)]).toEqual([0, ["done"]]);
  });
});

describe("the list for administrators, after the feature was switched off", () => {
  beforeEach(async () => {
    quiet();
    calls.deliver = () => {
      throw new Error("no");
    };
    await edit(inA, { [inA.type]: "bug" });
    await giveUp();
    calls.deliver = undefined;
    calls.delivered.length = 0;
    await turn(a, false);
  });
  const again = (id: number) => boris.post(`/api/admin/event-deliveries/${id}/retry`);

  it("trying again while it is off is refused and says why, and the line stays", async () => {
    const [line] = await listed();
    const refused = ok(await again(line!.id), 409);
    expect(refused).toMatchObject({ error: "feature_off", message: expect.any(String) });
    await idle();
    expect([calls.delivered.length, await listed()]).toEqual([0, [line]]);
    ok(await boris.delete(`/api/admin/event-deliveries/${line!.id}`));
    expect(await listed()).toEqual([]);
  });

  it("once it is on again nothing comes by itself, and trying again delivers it", async () => {
    await turn(a, true);
    later();
    await idle();
    expect(calls.delivered).toEqual([]);
    const [line] = await listed();
    ok(await again(line!.id));
    await idle();
    expect(calls.delivered.map(({ event, attempt }) => [event.pageId, attempt])).toEqual([[inA.row, 1]]);
    expect(await listed()).toEqual([]);
  });
});

describe("a job", () => {
  it("is done once, in the space it is about, with what it was started with", async () => {
    expect([job({ pageId: inA.row }, { n: 1 }), job({ workspaceId: a }, { n: 2 }), job({ pageId: inB.row }), job({ workspaceId: b })]).toEqual([
      ...[true, true, false, false],
    ]);
    await idle();
    expect(calls.jobs).toEqual([
      [a, { n: 1 }],
      [a, { n: 2 }],
    ]);
    // Nothing was kept for the space where it is off.
    expect(lines()).toHaveLength(2);
    expect(() => job({ workspaceId: a }, null, {}, "probe-other")).toThrow("no job named");
    expect(() => app.db.transaction((tx) => app.spaceFeatures.startJob(tx, "other", "probe-job", null, { workspaceId: a }))).toThrow("no job named");
  });

  it("is there with the change that decided on it, or neither is", async () => {
    expect(() =>
      app.db.transaction((tx) => {
        app.spaceFeatures.startJob(tx, "probe", "probe-job", null, { workspaceId: a });
        throw new Error("undone");
      }),
    ).toThrow("undone");
    await idle();
    expect([calls.jobs, count("events")]).toEqual([[], 0]);
  });

  it("can be started by a handler, in its step", async () => {
    calls.deliver = (delivery, { workspaceId }) =>
      delivery.once("start", (tx) => app.spaceFeatures.startJob(tx, "probe", "probe-job", { of: delivery.event.pageId }, { workspaceId }));
    await edit(inA, { [inA.type]: "bug" });
    await idle();
    await idle();
    expect(calls.jobs).toEqual([[a, { of: inA.row }]]);
  });

  it("goes on where it was after a failure, and is listed when it never ends", async () => {
    quiet();
    const wrote: string[] = [];
    calls.job = ({ once, attempt }) => {
      const first = once("first", () => (wrote.push("first"), { id: 7 }));
      if (attempt < 3) throw new TypeError("no answer yet");
      once("second", () => void wrote.push(`second ${first.id}`));
    };
    job({ workspaceId: a });
    await idle();
    expect(lines()).toMatchObject([{ state: "waiting", attempts: 1, error: "TypeError" }]);
    for (let i = 0; i < 2; i++) (later(), await idle());
    expect([wrote, lines().map(({ state }) => state)]).toEqual([["first", "second 7"], ["done"]]);
    calls.job = () => Promise.reject(new TypeError("never"));
    job({ workspaceId: a });
    await giveUp();
    expect(await listed()).toMatchObject([{ handler: "Probe job", error: "TypeError", attempts: MAX_ATTEMPTS }]);
  });

  it("waits for those of the same order, and for no other", async () => {
    const first = gate();
    calls.job = ({ decision }) => (decision === 1 ? first.opened : undefined);
    for (const n of [1, 2]) job({ workspaceId: a }, n, { order: "one repository" });
    job({ workspaceId: a }, 3);
    const all = idle();
    await vi.waitFor(() => expect(calls.jobs.map(([, n]) => n)).toEqual([1, 3]));
    first.open();
    await all;
    expect(calls.jobs.map(([, n]) => n)).toEqual([1, 3, 2]);
  });

  it("that takes too long is over, and its signal says so", async () => {
    await app.close();
    await begin(0.05);
    await fill();
    quiet();
    let told: unknown;
    calls.job = ({ signal }) => new Promise(() => signal.addEventListener("abort", () => (told = signal.reason)));
    job({ workspaceId: a });
    await idle();
    expect(lines()).toMatchObject([{ state: "waiting", attempts: 1, error: "timeout" }]);
    expect(told).toBeInstanceOf(DeliveryError);
  });

  it("isn't done any more once the feature is switched off, also if it is on again before its turn", async () => {
    quiet();
    calls.job = () => Promise.reject(new Error("not now"));
    job({ workspaceId: a });
    job({ pageId: inA.row });
    await idle();
    await turn(a, false);
    expect(lines().map(({ state }) => state)).toEqual(["done", "done"]);
    await turn(a, true);
    calls.jobs.length = 0;
    later();
    await idle();
    expect([calls.jobs, await listed()]).toEqual([[], []]);
  });

  it.each(["switched off", "forbidden"])("%s while it is at work: it changes nothing any more, and that is no failure", async (how) => {
    const warned = quiet()[0];
    const wrote: string[] = [];
    calls.job = async ({ once }, { on }) => {
      once("before", () => void wrote.push("before"));
      if (how === "forbidden") allowed(false);
      else await turn(a, false);
      wrote.push(String(on()));
      once("after", () => void wrote.push("after"));
    };
    job({ workspaceId: a });
    await idle();
    expect([wrote, lines().map(({ state }) => state), warned!.mock.calls.length]).toEqual([["before", "false"], ["done"], 0]);
  });

  it("goes with its space, as do its rounds and its dates", async () => {
    quiet();
    calls.job = calls.round = () => Promise.reject(new Error("not now"));
    job({ workspaceId: a });
    await tick();
    expect([count("events"), count("event_deliveries"), count("feature_timers")]).toEqual([2, 2, 1]);
    raw().prepare("DELETE FROM pages WHERE workspace_id = ?").run(a);
    raw().prepare("DELETE FROM workspaces WHERE id = ?").run(a);
    expect([count("events"), count("event_deliveries"), count("feature_timers")]).toEqual([0, 0, 0]);
  });
});

it.each([
  ["a job and a handler of a feature", "probe-rows"],
  ["a job and a handler of the server itself", "notices"],
])("%s can't have one name", async (_, name) => {
  const change = (feature: SpaceFeature): SpaceFeature => ({ ...feature, jobs: () => [{ name, label: () => "", reach: "inside", run: () => undefined }] });
  await expect(makeProbeApp(calls, undefined, undefined, undefined, { change })).rejects.toThrow(`named ${name} already`);
});

describe("a timer", () => {
  it("has a round at once where the feature is on, then one each time it is due", async () => {
    const now = Date.now();
    await tick(now);
    expect(calls.rounds).toEqual([a]);
    await tick(now + MINUTE - 1);
    expect(calls.rounds).toEqual([a]);
    await tick(now + MINUTE);
    expect(calls.rounds).toEqual([a, a]);
    // Switched on later, a space has its first round then.
    await turn(b, true);
    await tick(now + MINUTE + 1);
    expect(calls.rounds).toEqual([a, a, b]);
    // A round that is over leaves nothing behind.
    expect([count("events"), count("event_deliveries")]).toEqual([0, 0]);
  });

  it("has one round for all the times it was missed", async () => {
    const now = Date.now();
    await tick(now);
    await tick(now + 100 * MINUTE);
    await tick(now + 100 * MINUTE + 1);
    expect(calls.rounds).toEqual([a, a]);
  });

  it("isn't held up by a clock that was ahead", async () => {
    const now = Date.now();
    await tick(now + 1000 * MINUTE);
    await tick(now);
    expect(calls.rounds).toEqual([a, a]);
  });

  it("goes on after a round that failed while the clock was ahead", async () => {
    quiet();
    calls.round = () => Promise.reject(new Error("no"));
    await tick();
    // As that clock wrote it down.
    const next = (at: number) => raw().prepare("UPDATE event_deliveries SET next_at = ? WHERE handler = 'probe-round'").run(at);
    next(Date.now() + 30 * 24 * 60 * MINUTE);
    calls.round = undefined;
    due();
    await tick();
    // Not at once: the attempt may still be at work.
    const at = raw().prepare("SELECT next_at FROM event_deliveries").pluck().get() as number;
    expect([at > Date.now() + MINUTE / 2, at <= Date.now() + MINUTE, calls.rounds]).toEqual([true, true, [a]]);
    next(0);
    await tick();
    expect([calls.rounds, lines()]).toEqual([[a, a], []]);
    await tick();
    expect(calls.rounds).toEqual([a, a, a]);
  });

  it("has no second round while one is at work or waits for another attempt", async () => {
    quiet();
    const working = gate();
    calls.round = () => working.opened;
    await app.spaceFeatures.timers.tick();
    const all = idle();
    await vi.waitFor(() => expect(calls.rounds).toEqual([a]));
    due();
    await app.spaceFeatures.timers.tick();
    expect(lines()).toHaveLength(1);
    working.open();
    await all;
    calls.round = () => Promise.reject(new Error("no"));
    await tick();
    due();
    await tick();
    expect([calls.rounds, lines()]).toMatchObject([[a, a], [{ state: "waiting", attempts: 1 }]]);
    await giveUp();
    expect(await listed()).toMatchObject([{ handler: "Probe timer", attempts: MAX_ATTEMPTS }]);
    // The next round is a new one.
    calls.round = undefined;
    calls.rounds.length = 0;
    await tick();
    expect([calls.rounds, lines().map(({ state }) => state)]).toEqual([[a], ["given_up"]]);
  });

  it("has no round where a policy forbids the feature, and has one when it doesn't any more", async () => {
    allowed(false);
    await tick();
    expect([calls.rounds, count("feature_timers")]).toEqual([[], 0]);
    allowed(true, 1);
    await tick();
    expect(calls.rounds).toEqual([a]);
  });

  it("has no round that another server on the same database took a moment before", async () => {
    const now = Date.now();
    vi.spyOn(app.spaceFeatures, "isOn").mockImplementationOnce(() => {
      raw()
        .prepare("INSERT INTO feature_timers (workspace_id, timer, next_at) VALUES (?, 'probe-round', ?)")
        .run(a, now + MINUTE);
      return true;
    });
    await tick(now);
    expect([calls.rounds, count("feature_timers")]).toEqual([[], 1]);
  });

  it("stops when the server is closed, which waits for the start of a round under way", async () => {
    let over = false;
    void app.spaceFeatures.timers.tick().then(() => (over = true));
    await app.close();
    expect([over, lines().length]).toEqual([true, 1]);
    raw().exec("DELETE FROM events; UPDATE feature_timers SET next_at = 0");
    await app.spaceFeatures.timers.tick();
    expect(lines()).toEqual([]);
  });

  it("starts with the server and stops with it", async () => {
    await app.close();
    await begin();
    await fill();
    // `fill` made the server ready before the feature was on.
    expect(calls.rounds).toEqual([]);
    const timers = createFeatureTimers(app.db, app.spaceFeatures, app.log);
    const set = vi.spyOn(globalThis, "setInterval");
    timers.start();
    expect(set).not.toHaveBeenCalled();
    timers.add("probe", { name: "probe-round", label: () => "", every: 1, run: () => undefined });
    timers.start();
    expect(set).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(calls.rounds).toEqual([a]));
    // However short it says: a minute.
    expect(raw().prepare("SELECT next_at FROM feature_timers").pluck().get()).toBeGreaterThan(Date.now() + MINUTE / 2);
    await timers.stop();
    due();
    await timers.tick();
    expect(lines()).toEqual([]);
    set.mockRestore();
  });
});

describe("a space that hangs doesn't hold up another", () => {
  it.each(["handler", "job", "timer"])("a %s", async (what) => {
    await turn(b, true);
    const hang = gate();
    const reached: string[] = [];
    const work = (_: unknown, { workspaceId }: { workspaceId: string }) => (reached.push(workspaceId), workspaceId === a ? hang.opened : undefined);
    [calls.deliver, calls.job, calls.round] = [work, work, (space, delivery) => work(delivery, space)];
    if (what === "timer") await app.spaceFeatures.timers.tick();
    for (let i = 0; i < 8; i++) {
      // More of the one than it may do at once, all before the other.
      if (what === "job") job({ workspaceId: a }, i);
      if (what === "handler") ok(await boris.post(`/api/databases/${inA.database}/rows`, { title: `${i}` }));
    }
    if (what === "job") job({ workspaceId: b });
    if (what === "handler") await edit(inB, { [inB.type]: "bug" });
    const all = idle();
    await vi.waitFor(() => expect(reached).toContain(b));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reached.filter((id) => id === a)).toHaveLength(what === "timer" ? 1 : 4);
    hang.open();
    await all;
    expect(reached.filter((id) => id === a)).toHaveLength(what === "timer" ? 1 : 8);
  });

  it("many spaces take turns, and each gets its own", async () => {
    const spaces = await Promise.all(Array.from({ length: 45 }, (_, i) => space(`S${i}`)));
    for (const id of spaces) await turn(id, true);
    const hang = gate();
    let [now, most] = [0, 0];
    calls.job = async () => {
      most = Math.max(most, ++now);
      await hang.opened;
      now--;
    };
    for (const id of spaces) for (const n of [1, 2]) job({ workspaceId: id }, n);
    const all = idle();
    await vi.waitFor(() => expect(now).toBe(40));
    hang.open();
    await all;
    expect(most).toBe(40);
    expect(new Set(calls.jobs.map(([id, n]) => `${id} ${n}`)).size).toBe(90);
    expect(calls.jobs).toHaveLength(90);
    // The five that found no room came before the others had nothing left to do.
    expect(new Set(calls.jobs.slice(0, 80).map(([id]) => id)).size).toBe(45);
  });
});

it("a look for work that fails is logged, and doesn't end the server", async () => {
  await app.close();
  const logged: unknown[] = [];
  const delivery = createEventDelivery(app.db, { warn: () => undefined, error: (found) => void logged.push((found as { handler: string }).handler) });
  delivery.register({ name: "probe-look", label: () => "", reach: "inside", mayRun: () => true, deliver: () => undefined });
  raw().close();
  await delivery.idle();
  expect(logged).toContain("probe-look");
});

describe("a restart", () => {
  it("each handler, job and timer gets what it was owed, and what was done isn't done again", async () => {
    await app.close();
    const file = onFile();
    await begin(undefined, file);
    await fill();
    const wrote: string[] = [];
    const halfway = (delivery: { once: <T>(effect: string, write: (tx: DbLike) => T) => T; event: { kind: string } }) => {
      delivery.once("note", () => void wrote.push(delivery.event.kind));
      return new Promise<void>(() => undefined);
    };
    [calls.deliver, calls.job, calls.round] = [halfway, halfway, (_, delivery) => halfway(delivery)];
    await edit(inA, { [inA.type]: "bug" });
    job({ workspaceId: a }, { n: 1 });
    await app.spaceFeatures.timers.tick();
    void idle();
    await vi.waitFor(() => expect(wrote.sort()).toEqual(["job.probe-job", "row.changed", "timer.probe-round"]));
    // Came due while the server was off, many times over.
    due();
    await startAgain(file);
    const repeated: string[] = [];
    const whole = (delivery: Parameters<typeof halfway>[0]) => void delivery.once("note", () => void repeated.push(delivery.event.kind));
    [calls.deliver, calls.job, calls.round] = [whole, whole, (_, delivery) => whole(delivery)];
    await idle();
    // Another process may still be at it: not before its time is over.
    expect([calls.delivered, calls.jobs, calls.rounds]).toEqual([[], [], []]);
    later();
    await idle();
    expect([calls.delivered.map(({ attempt }) => attempt), calls.jobs, calls.rounds, repeated]).toEqual([[2], [[a, { n: 1 }]], [a], []]);
    // The time that was missed: one round, as the last is over now.
    await tick();
    await tick();
    expect([calls.rounds, repeated]).toEqual([[a, a], ["timer.probe-round"]]);
    raw().close();
  });

  it("from a backup: what goes outside is given up and listed, the rest goes on", async () => {
    quiet();
    job({ workspaceId: a }, "out", {}, "probe-send");
    job({ workspaceId: a }, "in");
    raw().prepare("UPDATE event_deliveries SET state = 'waiting'").run();
    giveUpOutsideDeliveries(raw());
    await idle();
    expect(calls.jobs).toEqual([[a, "in"]]);
    expect(await listed()).toMatchObject([{ handler: "Probe request", error: "restored" }]);
  });
});

it("without a feature nothing runs: no timer, no handler more, and no event", async () => {
  await app.close();
  const set = vi.spyOn(globalThis, "setInterval");
  const startOf = (app: FastifyInstance) => vi.spyOn(app.spaceFeatures.timers, "tick");
  app = await makeApp(undefined, {}, { spaceFeatures: [] });
  const tick = startOf(app);
  boris = await setupAdmin(app);
  expect([...app.eventDelivery.handlers.values()].filter(({ mayRun }) => mayRun)).toEqual([]);
  a = await space("A");
  inA = await items(a);
  await edit(inA, { [inA.type]: "bug" });
  expect(count("events")).toBe(0);
  expect(tick).not.toHaveBeenCalled();
  set.mockRestore();
});
