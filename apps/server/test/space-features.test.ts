import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { LOCALES, type PageRole } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditEvents, spaceFeatures, teams, workspaceOwnership } from "../src/db/schema.js";
import { announceEvent } from "../src/event-handlers.js";
import { builtinPluginsDir } from "../src/plugins.js";
import { patchPolicy } from "../src/policy.js";
import { SPACE_FEATURES, SpaceFeatures, type FeatureRoute } from "../src/space-features.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { MANIFEST, makeProbeApp, repositories, routesOf, type Calls } from "./space-feature-fixture.js";

let app: FastifyInstance;
/** An administrator who is in neither space. */
let boris: Client;
/** Owns A and B. */
let anna: Client;
/** Belongs to A only, to B only. */
let ada: Client;
let bea: Client;
/** Has one page of A, and nothing else. */
let cleo: Client;
let a: string;
let b: string;
/** A database with a row, and a page, in each. */
let inA: Things;
let inB: Things;
let calls: Calls;

interface Things {
  database: string;
  row: string;
  page: string;
}

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const notFound = (res: LightMyRequestResponse, what = "") => expect([res.statusCode, res.json().error], what).toEqual([404, "not_found"]);

async function things(space: string): Promise<Things> {
  const database = ok(await anna.post("/api/databases", { workspaceId: space, title: "Items" })).database.id;
  const row = ok(await anna.post(`/api/databases/${database}/rows`, { title: "An item" })).row.id;
  return { database, row, page: await anna.createPage(space, "A project") };
}
const person = (name: string) => inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.com`, password: `${name}-password`, locale: "en" });
const space = async (name: string) => ok(await anna.post("/api/workspaces", { name })).workspace.id as string;
const join = async (client: Client, id: string, role = "editor") => ok(await anna.put(`/api/workspaces/${id}/members`, { userId: await client.id(), role }));

const available = async (enabled: boolean) => ok(await boris.patch("/api/admin/plugins/probe", { enabled }));
const turn = async (id: string, enabled: boolean) => ok(await anna.patch(`/api/workspaces/${id}/features/probe`, { enabled }));
const featuresFor = async (client: Client) => {
  const { workspaces } = ok(await client.get("/api/workspaces"));
  return Object.fromEntries(workspaces.filter((w: { features?: string[] }) => w.features).map((w: { id: string; features: string[] }) => [w.id, w.features]));
};
const routesIn = (id: string, { row }: Things) => routesOf(app, { page: row, space: id, own: `repository of ${id}` });
/** All routes of all features, each asked by somebody who may do everything in that space. */
async function walk(id: string, of: Things, client = anna, headers?: Record<string, string>) {
  const answers: LightMyRequestResponse[] = [];
  for (const { method, url } of routesIn(id, of))
    answers.push(await client.request(method, url, method === "GET" || method === "DELETE" ? undefined : { projectId: of.page }, headers));
  return answers;
}
const editRow = async ({ database, row }: Things, title: string) => ok(await anna.patch(`/api/databases/${database}/rows/${row}`, { title }));
const round = () => {
  const [feature] = app.spaceFeatures.all;
  return app.spaceFeatures.runTimer(app, feature!.id, feature!.timers![0]!);
};
const waiting = () => app.db.$client.prepare("SELECT count(*) FROM event_deliveries WHERE state = 'waiting'").pluck().get();
/** A delivery that failed is due again at once. */
const later = () => app.db.$client.prepare("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'").run();

beforeEach(async () => {
  calls = { routes: [], rounds: [], asked: [], delivered: [] };
  app = await makeProbeApp(calls);
  boris = await setupAdmin(app);
  [anna, ada, bea, cleo] = [await person("Anna"), await person("Ada"), await person("Bea"), await person("Cleo")];
  [a, b] = [await space("A"), await space("B")];
  await join(ada, a);
  await join(bea, b);
  [inA, inB] = [await things(a), await things(b)];
  ok(await anna.put(`/api/pages/${inA.page}/shares`, { userId: await cleo.id(), role: "editor" }));
  repositories.clear();
  for (const id of [a, b]) repositories.set(`repository of ${id}`, id);
  await available(true);
  await turn(a, true);
});
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000 });

describe("on in one space, off in the other", () => {
  it("every route works in the one and is not found in the other", async () => {
    const on = await walk(a, inA);
    // One of them is the route every feature has, which asks nothing of it.
    expect(on.map((res) => [res.statusCode, res.json().space ?? res.json().on])).toEqual(
      app.spaceFeatures.all[0]!.routes!.map(({ path }) => [200, path === "/on/:pageId" ? true : a]),
    );
    expect(calls.routes).toHaveLength(app.spaceFeatures.all[0]!.routes!.length - 1);
    calls.routes.length = 0;
    for (const res of await walk(b, inB)) notFound(res, res.raw.req.url);
    expect(calls.routes).toEqual([]);
  });

  it("its timer runs for the one", async () => {
    await round();
    expect(calls.rounds).toEqual([a]);
  });

  it("its handlers are asked about changes of the one, and get no event of the other", async () => {
    await editRow(inA, "Changed in A");
    await editRow(inB, "Changed in B");
    for (const { page } of [inA, inB]) app.db.transaction((tx) => announceEvent(tx, { kind: "probe.happened", pageId: page, content: {} }));
    app.db.transaction((tx) => announceEvent(tx, { kind: "probe.happened", content: {} }));
    await app.eventDelivery.idle();
    expect(calls.asked).toEqual([a]);
    expect(calls.delivered.map(({ event }) => event.pageId)).toEqual([inA.row, inA.page]);
    // For the other, nothing was even kept, which would wait for the feature to be switched on.
    expect(app.db.$client.prepare("SELECT count(*) FROM event_deliveries").pluck().get()).toBe(2);
  });
});

describe("who is told", () => {
  it("the members of the space, and nobody else", async () => {
    expect(await featuresFor(anna)).toEqual({ [a]: ["probe"] });
    expect(await featuresFor(ada)).toEqual({ [a]: ["probe"] });
    for (const client of [bea, cleo, boris]) expect(await featuresFor(client)).toEqual({});
  });

  it("somebody who belongs only to the other space finds nothing of it", async () => {
    for (const res of await walk(a, inA, bea)) notFound(res, res.raw.req.url);
    for (const res of await walk(b, inB, bea)) notFound(res, res.raw.req.url);
    expect(calls.routes).toEqual([]);
    const { plugins } = ok(await bea.get("/api/plugins"));
    expect(JSON.stringify(plugins)).not.toContain("probe");
  });

  it("somebody with one shared page has the feature on that page, and hears nothing of the space", async () => {
    const shared = `/api/features/probe/items/${inA.page}`;
    ok(await cleo.get(shared));
    // Their role there counts: an editor doesn't delete.
    notFound(await cleo.delete(shared));
    notFound(await cleo.get(`/api/features/probe/items/${inA.row}`));
    notFound(await cleo.get(`/api/features/probe/spaces/${a}/report`));
    notFound(await cleo.get(`/api/features/probe/repositories/${encodeURIComponent(`repository of ${a}`)}`));
    notFound(await cleo.get(`/api/workspaces/${a}/features`));
    for (const url of ["/api/workspaces", "/api/plugins", "/api/pages/shared", `/api/pages/${inA.page}`, "/api/auth/me"])
      expect((await cleo.get(url)).body, url).not.toContain("probe");
  });

  it("the role a route needs counts in a space too, and full is for its owners", async () => {
    const may = async (role: PageRole) => {
      try {
        app.spaceFeatures.requireSpace(app.db, await ada.id(), "probe", a, role);
        return true;
      } catch {
        return false;
      }
    };
    for (const [own, upTo] of [
      ["viewer", 1],
      ["commenter", 2],
      ["editor", 3],
      ["owner", 4],
    ] as const) {
      await join(ada, a, own);
      expect(await Promise.all((["viewer", "commenter", "editor", "full"] as const).map(may)), own).toEqual([1, 2, 3, 4].map((n) => n <= upTo));
    }
  });

  it("only its owners see the switch, and only what is available on the server", async () => {
    const url = `/api/workspaces/${a}/features`;
    expect(ok(await anna.get(url)).features).toMatchObject([{ id: "probe", name: "Probe", enabled: true, allowed: true }]);
    for (const client of [ada, bea, boris]) {
      notFound(await client.get(url));
      notFound(await client.patch(`${url}/probe`, { enabled: false }));
    }
    notFound(await anna.patch(`${url}/other`, { enabled: true }));
    // The space that each account has for itself isn't managed by anybody.
    const own = app.db.$client
      .prepare("SELECT id FROM workspaces WHERE kind = 'account' AND created_by = ?")
      .pluck()
      .get(await anna.id());
    notFound(await anna.get(`/api/workspaces/${own}/features`));
    notFound(await anna.patch(`/api/workspaces/${own}/features/probe`, { enabled: true }));
    // What is switched on per space isn't one of the plugins that the setup assistant counts.
    expect(ok(await boris.get("/api/admin/setup")).plugins).toEqual({ enabled: 0, total: 0 });
    await available(false);
    expect(ok(await anna.get(url)).features).toEqual([]);
    notFound(await anna.patch(`${url}/probe`, { enabled: false }));
  });

  it("without an account, or with a token, its routes do nothing", async () => {
    for (const res of await walk(a, inA, new Client(app))) expect(res.statusCode).toBe(401);
    const { token } = ok(await anna.post("/api/tokens", { name: "Script", workspaceIds: [a], readOnly: false, expiresInDays: null }));
    for (const res of await walk(a, inA, new Client(app), { authorization: `Bearer ${token}` })) expect(res.statusCode).toBe(403);
    expect(calls.routes).toEqual([]);
  });

  it("open tabs of the members hear of each switch", async () => {
    const tab = async (client: Client) => {
      const got: { type: string }[] = [];
      const res = { write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse;
      app.liveEvents.connect(await client.id(), res);
      return () => got.splice(0).filter(({ type }) => type === "access").length;
    };
    app.liveEvents.flush();
    const [member, other, shared] = [await tab(ada), await tab(bea), await tab(cleo)];
    const heard = () => (app.liveEvents.flush(), [member(), other()]);
    await turn(a, false);
    expect(heard()).toEqual([1, 0]);
    // Whoever has a page of the space, and may have a section of the feature on it.
    expect(shared()).toBe(1);
    await turn(a, true);
    expect(heard()).toEqual([1, 0]);
    expect(shared()).toBe(1);
    ok(await anna.patch(`/api/workspaces/${a}/features/probe`, { values: { unit: "hours" } }));
    expect(heard()).toEqual([0, 0]);
    // The first time in a space, too.
    await turn(b, true);
    expect(heard()).toEqual([0, 1]);
    expect(shared()).toBe(0);
    await turn(b, false);
    heard();
    await available(false);
    expect(heard()).toEqual([1, 0]);
    patchPolicy(app.db, { kind: "instance" }, 0, { features: { plugins: false } });
    expect(heard()).toEqual([1, 0]);

    // Of a policy: only what it says of plugins, and only if it is that of the space.
    app.db.insert(teams).values({ id: "team_x", name: "Team" }).run();
    patchPolicy(app.db, { kind: "team", id: "team_x" }, 0, { features: { plugins: false } });
    patchPolicy(app.db, { kind: "account", id: await boris.id() }, 0, { features: { plugins: false } });
    patchPolicy(app.db, { kind: "account", id: await anna.id() }, 0, { limits: { aiRequestsPerDay: 5 } });
    expect(heard()).toEqual([0, 0]);
    patchPolicy(app.db, { kind: "account", id: await anna.id() }, 1, { features: { plugins: false } });
    expect(heard()).toEqual([1, 0]);
    app.db.insert(workspaceOwnership).values({ workspaceId: a, teamId: "team_x" }).run();
    patchPolicy(app.db, { kind: "team", id: "team_x" }, 1, { pluginAllowlist: ["probe"] }, (id) => app.plugins.isInstalled(id));
    expect(heard()).toEqual([1, 0]);
  });

  it("open tabs hear when a space passes to an owner whose rules are others", async () => {
    await join(bea, a);
    patchPolicy(app.db, { kind: "account", id: await bea.id() }, 0, { features: { plugins: false } });
    app.db.insert(teams).values({ id: "team_y", name: "Team" }).run();
    patchPolicy(app.db, { kind: "team", id: "team_y" }, 0, { features: { plugins: false } });
    const got: string[] = [];
    const res = { write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, "")).type), end() {} } as unknown as ServerResponse;
    app.liveEvents.flush();
    app.liveEvents.connect(await ada.id(), res);
    const heard = () => (app.liveEvents.flush(), got.splice(0).filter((type) => type === "access").length);
    const owns = async () => !!(await featuresFor(ada))[a];
    heard();

    // Somebody else's role changes nothing for Ada.
    await join(bea, a, "viewer");
    expect([heard(), await owns()]).toEqual([0, true]);
    await join(bea, a, "owner");
    heard();
    app.db.$client.prepare("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = ? AND user_id = ?").run(a, await anna.id());
    expect([heard(), await owns()]).toEqual([1, false]);
    app.db.$client.prepare("UPDATE workspace_members SET role = 'owner' WHERE workspace_id = ? AND user_id = ?").run(a, await anna.id());
    expect([heard(), await owns()]).toEqual([1, true]);

    app.db.insert(workspaceOwnership).values({ workspaceId: a, teamId: "team_y" }).run();
    expect([heard(), await owns()]).toEqual([1, false]);
    // From one team to another.
    app.db.insert(teams).values({ id: "team_z", name: "Team" }).run();
    app.db.update(workspaceOwnership).set({ teamId: "team_z" }).run();
    expect([heard(), await owns()]).toEqual([1, true]);
    app.db.delete(workspaceOwnership).run();
    expect([heard(), await owns()]).toEqual([1, true]);

    // The owner whose rules counted leaves, and comes back.
    const member = app.db.$client.prepare("SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?").get(a, await anna.id()) as Record<
      string,
      unknown
    >;
    app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(a, await anna.id());
    expect([heard(), await owns()]).toEqual([1, false]);
    const columns = Object.keys(member);
    app.db.$client.prepare(`INSERT INTO workspace_members (${columns.join()}) VALUES (${columns.map(() => "?").join()})`).run(...Object.values(member));
    expect([heard(), await owns()]).toEqual([1, true]);
  });
});

describe("whether it is on for a page", () => {
  const on = (client: Client, page: string, feature = "probe") => client.get(`/api/features/${feature}/on/${page}`);
  /** The whole answer, which has to be that of something that doesn't exist. */
  const nothing = async (client: Client, page: string) => {
    const res = await on(client, page);
    notFound(res);
    expect(res.json()).toEqual((await on(client, "no-such-page")).json());
    expect(res.json()).toEqual((await on(client, page, "no_such_feature")).json());
  };

  it("is told to whoever can read the page, and about that page only", async () => {
    for (const client of [anna, ada]) expect(ok(await on(client, inA.row))).toEqual({ on: true });
    // Cleo has one page of the space.
    expect(ok(await on(cleo, inA.page))).toEqual({ on: true });
    await nothing(cleo, inA.row);
    // Reading is enough.
    ok(await anna.put(`/api/pages/${inA.page}/shares`, { userId: await cleo.id(), role: "viewer" }));
    expect(ok(await on(cleo, inA.page))).toEqual({ on: true });
    for (const client of [bea, boris]) await nothing(client, inA.page);
    await nothing(ada, inB.page);
  });

  it("is the same answer whether it is off there, forbidden, not made available or not allowed", async () => {
    await nothing(anna, inB.page);
    app.db.insert(teams).values({ id: "team_c", name: "Team" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: a, teamId: "team_c" }).run();
    patchPolicy(app.db, { kind: "team", id: "team_c" }, 0, { features: { plugins: false } });
    for (const client of [anna, cleo]) await nothing(client, inA.page);
    app.db.delete(workspaceOwnership).run();
    ok(await on(cleo, inA.page));
    await turn(a, false);
    for (const client of [anna, cleo]) await nothing(client, inA.page);
    await turn(a, true);
    await available(false);
    for (const client of [anna, cleo]) await nothing(client, inA.page);
  });
});

describe("the list of spaces", () => {
  const statements = async () => {
    const prepare = vi.spyOn(app.db.$client, "prepare");
    const ids = app.db.$client.prepare("SELECT id FROM workspaces WHERE kind = 'shared'").pluck().all() as string[];
    prepare.mockClear();
    const found = app.spaceFeatures.onIn(app.db, ids);
    const count = prepare.mock.calls.length;
    prepare.mockRestore();
    return { count, found };
  };

  it("asks no more for many spaces with a feature than for one, and answers each by its owner's policy", async () => {
    const one = await statements();
    expect([...one.found]).toEqual([[a, ["probe"]]]);
    const more: string[] = [];
    for (let i = 0; i < 8; i++) more.push(await space(`More ${i}`));
    for (const id of more) await turn(id, true);
    const many = await statements();
    expect([...many.found.keys()].sort()).toEqual([a, ...more].sort());
    expect(many.count).toBe(one.count);

    // Each by the policy of who owns it: a team that forbids plugins, among spaces of an account that doesn't.
    app.db.insert(teams).values({ id: "team_d", name: "Team" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: more[3]!, teamId: "team_d" }).run();
    patchPolicy(app.db, { kind: "team", id: "team_d" }, 0, { pluginAllowlist: [] }, (id) => app.plugins.isInstalled(id));
    expect([...(await statements()).found.keys()].sort()).toEqual([a, ...more.filter((id) => id !== more[3])].sort());
  });
});

describe("switched off", () => {
  it("by the space or for the whole server, every route is not found, and on again everything is back", async () => {
    ok(await anna.patch(`/api/workspaces/${a}/features/probe`, { values: { unit: "hours" } }));
    for (const [off, on] of [
      [() => turn(a, false), () => turn(a, true)],
      [() => available(false), () => available(true)],
    ] as const) {
      await off();
      expect(await featuresFor(anna)).toEqual({});
      for (const res of await walk(a, inA)) notFound(res, res.raw.req.url);
      await round();
      await editRow(inA, `Changed ${calls.routes.length}`);
      await app.eventDelivery.idle();
      expect([calls.routes, calls.rounds, calls.asked, calls.delivered]).toEqual([[], [], [], []]);
      await on();
      expect(await featuresFor(anna)).toEqual({ [a]: ["probe"] });
      for (const res of await walk(a, inA)) if (!ok(res).on) expect(res.json().settings.unit).toBe("hours");
      await round();
      expect(calls.rounds).toEqual([a]);
      calls.routes.length = calls.rounds.length = 0;
    }
  });

  it("for the whole server, its addresses answer everybody as if they didn't exist", async () => {
    await available(false);
    for (const client of [anna, new Client(app)]) for (const res of await walk(a, inA, client)) notFound(res);
    for (const res of await walk(a, inA, new Client(app), { authorization: "Bearer nt_wrong" })) notFound(res);
  });

  it.each([
    ["in the space", () => turn(a, false), () => turn(a, true)],
    ["for the whole server", () => available(false), () => available(true)],
  ])("%s while an event waits: it is dropped, also if the feature is on again when it is due", async (_where, off, on) => {
    calls.deliver = () => {
      throw new Error("not now");
    };
    await editRow(inA, "Changed");
    await app.eventDelivery.idle();
    expect([calls.delivered.length, waiting()]).toEqual([1, 1]);
    calls.deliver = undefined;
    await off();
    expect(waiting()).toBe(0);
    await on();
    later();
    await app.eventDelivery.idle();
    expect(calls.delivered).toHaveLength(1);
    // What happens from now on arrives.
    await editRow(inA, "Changed again");
    await app.eventDelivery.idle();
    expect(calls.delivered).toHaveLength(2);
  });

  it("drops what waits in that space only", async () => {
    await turn(b, true);
    calls.deliver = () => {
      throw new Error("not now");
    };
    for (const of of [inA, inB]) await editRow(of, "Changed");
    await app.eventDelivery.idle();
    calls.deliver = undefined;
    await turn(a, false);
    calls.delivered.length = 0;
    later();
    await app.eventDelivery.idle();
    expect(calls.delivered.map(({ event }) => event.pageId)).toEqual([inB.row]);
  });

  it("while a handler is at work: it can change nothing any more", async () => {
    const wrote: string[] = [];
    calls.deliver = async ({ once }) => {
      await turn(a, false);
      once("step", () => void wrote.push("written"));
    };
    await editRow(inA, "Changed");
    await app.eventDelivery.idle();
    expect([calls.delivered.length, wrote, waiting()]).toEqual([1, [], 0]);
  });

  it("while a round of its timer is under way: the spaces that wait for their turn have none", async () => {
    await turn(b, true);
    calls.round = async (current) => {
      await turn(current.workspaceId === a ? b : a, false);
      expect(current.on()).toBe(true);
      await turn(current.workspaceId, false);
      expect(current.on()).toBe(false);
    };
    await round();
    expect(calls.rounds).toHaveLength(1);
  });

  it("its timer starts with the server, has one round at a time, and stops with the server", async () => {
    const [start, stop] = [vi.spyOn(SpaceFeatures.prototype, "startTimers"), vi.spyOn(SpaceFeatures.prototype, "stop")];
    const other = await makeProbeApp({ routes: [], rounds: [], asked: [], delivered: [] });
    await other.ready();
    expect([start.mock.calls.length, stop.mock.calls.length]).toEqual([1, 0]);
    await other.close();
    expect(stop).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();

    let end = () => {};
    calls.round = () => new Promise<void>((resolve) => (end = resolve));
    const soon = () => new Promise((resolve) => setTimeout(resolve, 20));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      app.spaceFeatures.startTimers(app);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(calls.rounds).toEqual([a]);
      end();
      await soon();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls.rounds).toEqual([a, a]);
      end();
      await soon();
      app.spaceFeatures.stop();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(calls.rounds).toEqual([a, a]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a space whose turn fails doesn't keep the others from theirs", async () => {
    await turn(b, true);
    calls.round = () => {
      throw new Error("no");
    };
    await round();
    expect(calls.rounds.sort()).toEqual([a, b].sort());
  });
});

describe("the policy of who owns the space", () => {
  const team = { kind: "team", id: "team_a" } as const;
  const installed = (id: string) => app.plugins.isInstalled(id);
  beforeEach(() => {
    app.db.insert(teams).values({ id: team.id, name: "Team" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: a, teamId: team.id }).run();
  });

  it("can name the feature, and wins over the owner's switch", async () => {
    await editRow(inA, "Before");
    patchPolicy(app.db, team, 0, { pluginAllowlist: [] }, installed);
    await app.eventDelivery.idle();
    expect(await featuresFor(anna)).toEqual({});
    for (const res of await walk(a, inA)) notFound(res, res.raw.req.url);
    await round();
    await editRow(inA, "Forbidden");
    await app.eventDelivery.idle();
    expect([calls.routes, calls.rounds, calls.delivered]).toEqual([[], [], []]);

    // The switch stays as it is and says why nothing happens. It can be switched off, and not on again.
    expect(ok(await anna.get(`/api/workspaces/${a}/features`)).features).toMatchObject([{ enabled: true, allowed: false }]);
    await turn(a, false);
    expect(ok(await anna.patch(`/api/workspaces/${a}/features/probe`, { enabled: true }), 403).error).toBe("plugins_off");

    patchPolicy(app.db, team, 1, { pluginAllowlist: ["probe"] }, installed);
    await turn(a, true);
    for (const res of await walk(a, inA)) ok(res);
  });

  it("without plugins has none of its features either, and says nothing about spaces of others", async () => {
    await turn(b, true);
    patchPolicy(app.db, team, 0, { features: { plugins: false } });
    for (const res of await walk(a, inA)) notFound(res);
    for (const res of await walk(b, inB)) ok(res);
    patchPolicy(app.db, { kind: "instance" }, 0, { features: { plugins: false } });
    for (const res of await walk(b, inB)) notFound(res);
  });
});

describe("an item in one space", () => {
  const link = (item: string, project: string) => anna.put(`/api/features/probe/items/${item}/project/${project}`, {});
  const linkByBody = (item: string, projectId: string) => anna.post(`/api/features/probe/items/${item}/project`, { projectId });

  it("can't be used to reach a project in another, whether the feature is off or on there", async () => {
    ok(await link(inA.row, inA.page));
    ok(await linkByBody(inA.row, inA.page));
    calls.routes.length = 0;
    for (const on of [false, true]) {
      await turn(b, on);
      for (const [item, project] of [
        [inA.row, inB.page],
        [inB.row, inA.page],
      ] as const) {
        notFound(await link(item, project));
        notFound(await linkByBody(item, project));
      }
    }
    expect(calls.routes).toEqual([]);
  });

  it("nor one that the person can't read", async () => {
    const hidden = `/api/features/probe/items/${inA.page}/project/${inA.row}`;
    ok(await anna.put(hidden, {}));
    notFound(await cleo.put(hidden, {}));
  });
});

describe("settings", () => {
  const change = (id: string, values: Record<string, unknown>) => anna.patch(`/api/workspaces/${id}/features/probe`, { values });
  const inUse = async () => ok(await anna.get(`/api/features/probe/spaces/${a}/report`)).settings;

  it("belong to the space, with passwords encrypted and never sent back", async () => {
    expect(await inUse()).toEqual({ unit: "points", secret: null });
    ok(await change(a, { unit: "hours", secret: "very secret" }));
    ok(await change(b, { secret: "another" }));
    expect(await inUse()).toEqual({ unit: "hours", secret: "very secret" });
    const answer = await anna.get(`/api/workspaces/${a}/features`);
    expect(ok(answer).features[0].values).toEqual({ unit: "hours", secret: { set: true } });
    const logged = app.db.select().from(auditEvents).where(eq(auditEvents.action, "workspace.feature_set")).all();
    expect(logged.map(({ targetId, details }) => [targetId, details])).toContainEqual([a, { feature: "probe", settings: ["secret", "unit"] }]);
    expect(logged.map(({ details }) => details)).toContainEqual({ feature: "probe", enabled: true });
    for (const text of [answer.body, JSON.stringify(logged), JSON.stringify(app.db.select().from(spaceFeatures).all())])
      expect(text).not.toContain("very secret");
    ok(await change(a, { secret: null }));
    expect((await inUse()).secret).toBeNull();
  });

  it("are checked, and not those of the server", async () => {
    for (const values of [{ unit: "miles" }, { unit: 3 }, { other: "x" }]) expect(ok(await change(a, values), 400).error).toBe("invalid_setting");
    const listed = ok(await boris.get("/api/admin/plugins")).plugins;
    expect(listed).toMatchObject([{ id: "probe", space: true, module: false, enabled: true, settings: [], values: {} }]);
    expect((await boris.patch("/api/admin/plugins/probe", { values: { unit: "hours" } })).statusCode).toBe(400);
    expect(await inUse()).toMatchObject({ unit: "points" });
  });

  it("write a line in the activity log only when something changes", async () => {
    const lines = () => app.db.select().from(auditEvents).where(eq(auditEvents.action, "workspace.feature_set")).all().length;
    const before = lines();
    for (const nothing of [{}, { enabled: true }, { values: {} }]) ok(await anna.patch(`/api/workspaces/${a}/features/probe`, nothing));
    expect(lines()).toBe(before);
    await turn(a, false);
    expect(lines()).toBe(before + 1);
  });

  it("go with the space", async () => {
    ok(await anna.delete(`/api/workspaces/${a}`));
    expect(app.db.select().from(spaceFeatures).all()).toEqual([]);
  });
});

describe("a feature can't forget the question", () => {
  const none = { routes: [], rounds: [], asked: [], delivered: [] };
  const register = (route: Partial<FeatureRoute>) => {
    const features = new SpaceFeatures(
      app.db,
      [{ id: "probe", routes: [{ method: "GET", role: "viewer", handler: () => null, ...route } as FeatureRoute] }],
      () => app.plugins,
      "x",
    );
    features.registerRoutes({ route: () => undefined } as unknown as FastifyInstance);
  };

  it("a route says what its address names, all of it", () => {
    expect(() => register({ path: "/items/:itemId", things: { itemId: "page" } })).not.toThrow();
    expect(() => register({ path: "/items", things: {} })).toThrow("names nothing that belongs to a space");
    expect(() => register({ path: "/items/:itemId", things: {} })).toThrow("what is itemId?");
    expect(() => register({ path: "/items/:itemId/to/:projectId", things: { itemId: "page" } })).toThrow("what is projectId?");
    expect(() => register({ path: "/items/:itemId", things: { itemId: "page", projectId: "page" } })).toThrow("what is projectId?");
    for (const path of ["items/:itemId", "/items/*", "/items/:itemId?", "/items/:itemId(\\d+)"])
      expect(() => register({ path, things: { itemId: "page" } })).toThrow();
  });

  it("nothing else can serve an address of a feature", async () => {
    const other = await makeProbeApp(none);
    try {
      expect(() => other.get("/api/features/probe/forgotten", async () => "everything")).toThrow("has to be one of the routes of its feature");
      expect(() => other.route({ method: ["GET", "POST"], url: "/api/features/other/:id", handler: async () => "everything" })).toThrow();
    } finally {
      await other.close();
    }
  });

  it("every route there is asks: with the feature off in the space, none answers", async () => {
    // For the features of this version. Above, the same walk with the probe.
    const real = await makeApp();
    try {
      const admin = await setupAdmin(real);
      const own = await admin.personalWorkspace();
      const page = await admin.createPage(own, "A page");
      for (const { id } of real.spaceFeatures.all) ok(await admin.patch(`/api/admin/plugins/${id}`, { enabled: true }));
      for (const { method, url } of routesOf(real, { page, space: own, own: "x" })) notFound(await admin.request(method, url), `${method} ${url}`);
    } finally {
      await real.close();
    }
  });
});

describe("manifests", () => {
  const none = (): Calls => ({ routes: [], rounds: [], asked: [], delivered: [] });
  const broken = async (...args: Parameters<typeof makeProbeApp> extends [unknown, ...infer Rest] ? Rest : never) => {
    const other = await makeProbeApp(none(), ...args);
    try {
      return { errors: other.plugins.broken.map(({ error }) => error), available: other.plugins.spaceFeatureAvailable("probe") };
    } finally {
      await other.close();
    }
  };

  it("of the features of this version exist, in every language", () => {
    for (const { id } of SPACE_FEATURES) {
      const manifest = JSON.parse(fs.readFileSync(path.join(builtinPluginsDir(), id, "manifest.json"), "utf8"));
      for (const text of [manifest.name, manifest.description]) expect(Object.keys(text).sort(), id).toEqual([...LOCALES].sort());
    }
  });

  it("only name features that ship with Nibloft, whole, and without anything for the whole server", async () => {
    expect(await broken([{ ...MANIFEST, enabledByDefault: true }])).toEqual({ errors: [], available: true });
    const { scope: _, ...unscoped } = MANIFEST;
    const on = { enabledByDefault: true };
    for (const manifest of [
      { ...unscoped, ...on },
      { ...MANIFEST, ...on, scope: "server" },
      { ...MANIFEST, ...on, server: "server.js" },
      { ...MANIFEST, ...on, blocks: [] },
    ]) {
      const { errors, available: there } = await broken([manifest]);
      expect([errors.length, there], JSON.stringify(manifest)).toEqual([1, false]);
    }
    expect((await broken([{ ...MANIFEST, id: "unknown" }])).errors).toHaveLength(1);
    // A plugin that somebody installed can't be one, nor take the place of one.
    expect(await broken([], [{ ...MANIFEST, ...on }])).toMatchObject({
      errors: [expect.stringContaining("only features that ship with Nibloft")],
      available: false,
    });
  });
});
