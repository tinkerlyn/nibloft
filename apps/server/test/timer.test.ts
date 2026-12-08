import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  advance,
  clock,
  defaults,
  elapsed,
  entryFor,
  initialState,
  HOUR,
  localTime,
  isLongEnough,
  MINUTE,
  pause,
  remaining,
  resume,
  reviewLimit,
  skip,
  start,
  stop,
  // @ts-expect-error The built-in plugin ships as plain JavaScript with no build step.
} from "../plugins/timer/assets/engine.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

describe("timer engine", () => {
  const beginning = Date.UTC(2026, 11, 8, 10);
  const durations = { ...defaults.durations, focus: 2, short: 1, long: 3, rounds: 2 };

  it("uses timestamps and excludes pauses from elapsed time", () => {
    const running = start({ ...initialState(), mode: "stopwatch" }, beginning);
    const paused = pause(running, beginning + MINUTE);
    expect(elapsed(paused, beginning + 20 * MINUTE)).toBe(MINUTE);
    const resumed = resume(paused, beginning + 20 * MINUTE);
    expect(clock(resumed, beginning + 21 * MINUTE)).toBe("02:00");
    expect(stop(resumed, beginning + 21 * MINUTE).state.status).toBe("idle");
  });

  it("catches up from exact boundaries and uses the long break after the configured round", () => {
    const running = start(initialState(durations), beginning);
    const prefs = { ...defaults, autoStartBreaks: true, autoStartFocus: true };
    const later = beginning + 6 * MINUTE;
    const caughtUp = advance(running, later, prefs);
    expect(caughtUp.events.map(({ phase, at }: { phase: string; at: number }) => [phase, at - beginning])).toEqual([
      ["focus", 2 * MINUTE],
      ["short", 3 * MINUTE],
      ["focus", 5 * MINUTE],
    ]);
    expect(caughtUp.state).toMatchObject({ status: "running", phase: "long", round: 2, focusMs: 4 * MINUTE });
    expect(remaining(caughtUp.state, later)).toBe(2 * MINUTE);
  });

  it("waits at a phase boundary when auto-start is off", () => {
    const prefs = { ...defaults, autoStartBreaks: false };
    const result = advance(start(initialState(durations), beginning), beginning + 60 * MINUTE, prefs);
    expect(result.events).toHaveLength(1);
    expect(result.state).toMatchObject({ status: "paused", phase: "short", runningSince: null, updatedAt: beginning + 2 * MINUTE });
    expect(remaining(result.state, beginning + 60 * MINUTE)).toBe(MINUTE);
  });

  it("ends a countdown at the deadline even if woken up much later", () => {
    const running = start({ ...initialState(), mode: "countdown", trackerId: "study" }, beginning);
    const result = advance(running, beginning + 45 * MINUTE, defaults);
    expect(result.state.status).toBe("idle");
    expect(result.events).toHaveLength(1);
    const end = beginning + 10 * MINUTE;
    expect(result.events[0]).toMatchObject({ phase: "countdown", at: end });
    expect(entryFor(running, end)).toMatchObject({ start: beginning, end, focusMs: 10 * MINUTE });
  });

  it("separates Pomodoro session and focus entries, including a partial focus", () => {
    const running = start({ ...initialState(durations), trackerId: "study", fields: { subject: ["math"] }, comment: "Notes" }, beginning);
    const prefs = { ...defaults, autoStartFocus: true };
    const at = beginning + 3 * MINUTE + 30_000;
    const { state, events } = advance(running, at, prefs);
    const first = entryFor(running, events[0].at, { phase: true });
    const partial = stop(state, at, { pomodoroLog: "focus" }).entry;
    expect(first).toMatchObject({ start: beginning, end: beginning + 2 * MINUTE, focusMs: 2 * MINUTE });
    expect(partial).toMatchObject({ start: beginning + 3 * MINUTE, end: at, focusMs: 30_000 });
    expect(partial.entryId).not.toBe(first.entryId);
    expect(isLongEnough(partial, { minMinutes: 1 })).toBe(false);
    expect(isLongEnough(partial, { minMinutes: 0.5 })).toBe(true);
    expect(stop(state, at, { pomodoroLog: "session" }).entry).toMatchObject({
      start: beginning,
      end: at,
      focusMs: 2 * MINUTE + 30_000,
      fields: { subject: ["math"] },
      comment: "Notes",
    });
  });
  it("uses the pause or phase boundary for entries stopped later", () => {
    const running = start({ ...initialState(durations), trackerId: "study" }, beginning);
    const pausedAt = beginning + MINUTE;
    const paused = pause(running, pausedAt);
    expect(stop(paused, beginning + HOUR, {}).entry).toMatchObject({ end: pausedAt, focusMs: MINUTE });
    const waiting = advance(running, beginning + HOUR, { ...defaults, autoStartBreaks: false }).state;
    expect(stop(waiting, beginning + HOUR, {}).entry).toMatchObject({ end: beginning + 2 * MINUTE, focusMs: 2 * MINUTE });
  });

  it("returns the partial focus entry on Skip in focus logging mode", () => {
    const running = start({ ...initialState(durations), trackerId: "study" }, beginning);
    const end = beginning + MINUTE;
    const tracker = { pomodoroLog: "focus", minMinutes: 2 };
    const skipped = skip(running, end, defaults, tracker);
    expect(skipped.state.phase).toBe("short");
    expect(skipped.entry).toMatchObject({ start: beginning, end, focusMs: MINUTE });
    expect(isLongEnough(skipped.entry, tracker)).toBe(false);
    expect(skip(running, end, defaults, { pomodoroLog: "session" }).entry).toBeNull();
  });

  it("stops a long catch-up at the end of the current cycle", () => {
    const running = start({ ...initialState(durations), trackerId: "study" }, beginning);
    const prefs = { ...defaults, autoStartFocus: true };
    const now = beginning + 30 * 24 * HOUR;
    const { state, events, entries } = advance(running, now, prefs, { pomodoroLog: "focus" });
    const boundary = beginning + 8 * MINUTE;
    expect(events.map(({ phase }: { phase: string }) => phase)).toEqual(["focus", "short", "focus", "long"]);
    expect(entries).toHaveLength(2);
    expect(state).toMatchObject({ status: "paused", phase: "focus", pausedAt: boundary, round: 3 });
    expect(stop(state, now, {}).entry).toMatchObject({ end: boundary, focusMs: 4 * MINUTE });
    const long = advance(running, boundary - 1, prefs).state;
    expect(advance(long, boundary + 250, prefs).state).toMatchObject({ status: "running", phase: "focus" });
    expect(advance(long, boundary + HOUR, prefs).state).toMatchObject({ status: "paused", phase: "focus", pausedAt: boundary });
  });

  it.each(["pomodoro", "countdown", "stopwatch"])("checks the tracker maximum in %s mode", (mode) => {
    const state = start({ ...initialState(), mode }, beginning);
    const tracker = { maxHours: 1 };
    const now = beginning + HOUR;
    expect(reviewLimit(state, now - 1, tracker, defaults, 0, null)).toBeNull();
    expect(reviewLimit(state, now, tracker, defaults, 0, null)).toMatchObject({ kind: "max", duration: HOUR });
    expect(reviewLimit(state, now, tracker, defaults, 0, beginning)).toBeNull();
  });

  it("checks input inactivity only for a running stopwatch when enabled", () => {
    const tracker = { maxHours: 8 };
    const prefs = { ...defaults, idleMinutes: 5 };
    const now = beginning + 10 * MINUTE;
    for (const mode of ["countdown", "pomodoro", "stopwatch"]) {
      const state = start({ ...initialState(), mode }, beginning);
      expect(reviewLimit(state, now, tracker, defaults, beginning, null)).toBeNull();
      const away = reviewLimit(state, now, tracker, prefs, beginning + MINUTE, null);
      expect(away).toEqual(mode === "stopwatch" ? { kind: "idle", session: beginning, at: beginning + MINUTE } : null);
    }
  });

  it("uses the offset of each timestamp at daylight-saving transitions", () => {
    const previous = process.env.TZ;
    process.env.TZ = "Europe/Budapest";
    try {
      expect(localTime(Date.parse("2026-03-29T00:55Z"))).toBe("2026-03-29T01:55");
      expect(localTime(Date.parse("2026-03-29T01:05Z"))).toBe("2026-03-29T03:05");
      expect(localTime(Date.parse("2026-10-25T00:55Z"))).toBe("2026-10-25T02:55");
      expect(localTime(Date.parse("2026-10-25T01:05Z"))).toBe("2026-10-25T02:05");
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});

let app: FastifyInstance;
let admin: Client;
let workspaceId: string;
const route = "/api/plugins/timer";
const account = { name: "Alice", email: "alice@example.com", password: "alice-password" };

function json(res: LightMyRequestResponse) {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

const entry = (trackerId: string, extra = {}) => ({
  entryId: "session:01",
  trackerId,
  mode: "stopwatch",
  start: "2026-12-08T09:00",
  end: "2026-12-08T09:25",
  now: "2026-12-08T09:25",
  focusMs: 25 * MINUTE,
  fields: {},
  comment: "Worked on the outline",
  ...extra,
});

async function database(title: string, parentId: string | null = null) {
  return json(await admin.post("/api/databases", { workspaceId, parentId, title })).database;
}

async function property(databaseId: string, name: string, type: string, config = {}) {
  return json(await admin.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property;
}

async function setupTracker() {
  const db = await database("Logs");
  const when = await property(db.id, "When", "date", { includeTime: true });
  const duration = await property(db.id, "Minutes", "number");
  const check = await property(db.id, "Billable", "checkbox");
  const kind = await property(db.id, "Kind", "select", { options: [{ id: "reading", name: "Reading" }] });
  const mode = await property(db.id, "Mode", "select", { options: [{ id: "timer-mode", name: "Chronomètre" }] });
  const title = db.properties.find((p: { type: string }) => p.type === "title");
  const tracker = {
    name: "Logs",
    databaseId: db.id,
    whenProperty: when.id,
    durationProperty: duration.id,
    modeProperty: mode.id,
    pickers: [{ propertyId: kind.id, required: true }],
    presets: { [check.id]: "yes" },
  };
  return { db, tracker, when, duration, check, kind, mode, title };
}

describe("timer plugin routes", () => {
  beforeEach(async () => {
    app = await makeApp();
    admin = await setupAdmin(app);
    workspaceId = await admin.personalWorkspace();
  });
  afterEach(() => app.close());

  it("loads by default and serves relative ES module imports with a JavaScript MIME type", async () => {
    const anonymous = new Client(app);
    const { plugins } = json(await anonymous.get("/api/plugins"));
    const plugin = plugins.find(({ id }: { id: string }) => id === "timer");
    expect(plugin).toMatchObject({ enabled: true });
    const client = await anonymous.get(plugin.clientUrl);
    expect(client.statusCode).toBe(200);
    expect(client.headers["content-type"]).toMatch(/^text\/javascript/);
    const model = new URL("./assets/model.js", "http://localhost" + plugin.clientUrl);
    const engine = await anonymous.get(new URL("./engine.js", model).pathname);
    expect(engine.statusCode).toBe(200);
    expect(engine.headers["content-type"]).toMatch(/^text\/javascript/);
    expect(engine.body).toContain("export function advance");
    const modules = await import("../plugins/timer/client.js" as string);
    expect(modules.activate).toBeTypeOf("function");
    const sdk = {
      React: {},
      locale: "en",
      registerAppWidget: vi.fn(),
      registerSidebarItem: vi.fn(),
      registerCommands: vi.fn(),
      registerAccountSection: vi.fn(),
    };
    modules.activate(sdk);
    for (const register of [sdk.registerAppWidget, sdk.registerSidebarItem, sdk.registerCommands, sdk.registerAccountSection]) {
      expect(register).toHaveBeenCalledOnce();
    }
    expect((await anonymous.get(route + "/state")).statusCode).toBe(401);
  });

  it("persists preferences for each user and rejects a stale state revision", async () => {
    const alice = await inviteUser(app, admin, account);
    expect(json(await admin.put(route + "/prefs", { durations: { focus: 50 }, sound: false })).prefs).toEqual({
      ...defaults,
      sound: false,
      durations: { ...defaults.durations, focus: 50 },
    });
    expect(json(await alice.get(route + "/prefs")).prefs).toEqual(defaults);

    const { state } = json(await admin.get(route + "/state"));
    const proposed = { ...start(state, Date.now()), writeId: "start-on-this-device" };
    const changed = json(await admin.put(route + "/state", { baseRev: 0, state: proposed })).state;
    expect(changed).toMatchObject({ rev: 1, status: "running", writeId: proposed.writeId });
    const conflict = await admin.put(route + "/state", { baseRev: 0, state: proposed });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().state).toEqual(changed);
    expect(json(await alice.get(route + "/state")).state).toMatchObject({ rev: 0, status: "idle" });
  });

  it("validates tracker mappings against real database columns", async () => {
    const { tracker, check, when, db } = await setupTracker();
    const path = route + "/trackers/study";
    expect((await admin.put(path, { ...tracker, whenProperty: check.id })).statusCode).toBe(400);
    expect((await admin.put(path, { ...tracker, pickers: [{ propertyId: when.id }] })).statusCode).toBe(400);
    expect(json(await admin.put(path, tracker)).tracker).toMatchObject({ id: "study", minMinutes: 1, maxHours: 8, pomodoroLog: "session" });
    expect(json(await admin.get(route + "/trackers")).trackers).toHaveLength(1);
    expect(json(await admin.get(route + "/databases")).databases).toEqual(expect.arrayContaining([expect.objectContaining({ id: db.id })]));
    expect(json(await admin.get(`${route}/databases/${db.id}/columns`)).properties).toEqual(expect.arrayContaining([expect.objectContaining({ id: when.id })]));
    json(await admin.delete(path));
    expect(json(await admin.get(route + "/trackers")).trackers).toEqual([]);
  });

  it("writes the requested cells, applies available presets, deduplicates concurrent retries and can undo the row", async () => {
    const { db, tracker, when, duration, check, kind, mode, title } = await setupTracker();
    json(await admin.put(route + "/trackers/study", tracker));
    expect((await admin.post(route + "/log", entry("study"))).statusCode).toBe(422);
    expect((await admin.post(route + "/log", entry("study", { focusMs: 1000 }))).json().error).toBe("timer_short");
    const payload = entry("study", { fields: { [kind.id]: "Reading" } });
    const requests = await Promise.all([admin.post(route + "/log", payload), admin.post(route + "/log", payload)]);
    const [first, second] = requests.map(json);
    expect(first.rowId).toBe(second.rowId);
    const { rows } = json(await admin.get(`/api/databases/${db.id}`)).database;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.rowId,
      title: payload.comment,
      values: {
        [title.id]: payload.comment,
        [when.id]: { start: payload.start, end: payload.end },
        [duration.id]: 25,
        [kind.id]: "reading",
      },
    });
    expect(rows[0].values).toMatchObject({ [check.id]: true, [mode.id]: "timer-mode" });
    const untracked = json(await admin.post(`/api/databases/${db.id}/rows`, { title: "Untracked" })).row;
    expect((await admin.delete(`${route}/log/${untracked.id}?trackerId=study`)).statusCode).toBe(404);
    expect((await admin.delete(`${route}/log/${first.rowId}?trackerId=wrong`)).statusCode).toBe(404);
    expect(json(await admin.get(`/api/databases/${db.id}`)).database.rows.map(({ id }: { id: string }) => id)).toEqual([first.rowId, untracked.id]);
    json(await admin.post(`/api/databases/${db.id}/rows/delete`, { ids: [untracked.id] }));
    expect(json(await admin.get(route + "/trackers/study/totals?now=2026-12-08T12:00"))).toEqual({ today: 25, week: 25 });
    json(await admin.delete(`${route}/log/${first.rowId}?trackerId=study`));
    expect(json(await admin.get(`/api/databases/${db.id}`)).database.rows).toHaveLength(0);
    expect(json(await admin.post(route + "/log", payload)).rowId).toBe(first.rowId);
  });

  it("creates both localized templates and wires grouped views and cascading relations", async () => {
    const study = json(await admin.post(route + "/templates/study", { workspaceId }));
    const work = json(await admin.post(route + "/templates/work", { workspaceId }));
    const pages = json(await admin.get(`/api/workspaces/${workspaceId}/pages`)).pages;
    expect(
      pages
        .filter(({ parentId }: { parentId: string }) => parentId === study.pageId)
        .map(({ title }: { title: string }) => title)
        .sort(),
    ).toEqual(["Matières", "Séances d’étude"]);
    expect(
      pages
        .filter(({ parentId }: { parentId: string }) => parentId === work.pageId)
        .map(({ title }: { title: string }) => title)
        .sort(),
    ).toEqual(["Clients", "Projets", "Temps enregistrés"]);
    const load = async (id: string) => json(await admin.get(`/api/databases/${id}`)).database;
    for (const { tracker } of [study, work]) {
      const detail = await load(tracker.databaseId);
      expect(detail.views).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            config: expect.objectContaining({
              groupBy: tracker.pickers[tracker.durationUnit === "minutes" ? 0 : 1].propertyId,
              calculations: { [tracker.durationProperty]: "sum" },
            }),
          }),
        ]),
      );
      expect(detail.rows).toEqual([]);
    }

    const { tracker } = work;
    const [clientPicker, projectPicker] = tracker.pickers.map(({ propertyId }: { propertyId: string }) => propertyId);
    const clientPath = `${route}/trackers/${tracker.id}/options/${clientPicker}`;
    const projectPath = `${route}/trackers/${tracker.id}/options/${projectPicker}`;
    const a = json(await admin.post(clientPath, { title: "Client A" })).option;
    const b = json(await admin.post(clientPath, { title: "Client B" })).option;
    const project = json(await admin.post(projectPath, { title: "Project A", fields: { [clientPicker]: [a.id] } })).option;
    expect(json(await admin.get(projectPath)).options).toEqual([{ ...project, fills: { [clientPicker]: [a.id] } }]);
    expect(json(await admin.get(`${projectPath}?filter=${b.id}`)).options).toEqual([]);
    expect(json(await admin.get(`${projectPath}?filter=${a.id}`)).options).toHaveLength(1);
    const billable = tracker.pickers[2].propertyId;
    const { rowId } = json(
      await admin.post(
        route + "/log",
        entry(tracker.id, {
          fields: { [clientPicker]: [a.id], [projectPicker]: [project.id] },
        }),
      ),
    );
    const { rows } = await load(tracker.databaseId);
    expect(rows).toMatchObject([{ id: rowId, values: { [billable]: true } }]);
    expect(json(await admin.get(route + "/trackers")).trackers).toEqual([study.tracker, work.tracker]);
  });

  it("rejects state with too many picker values or a long comment", async () => {
    const { state } = json(await admin.get(route + "/state"));
    const put = (patch: object) => admin.put(route + "/state", { baseRev: state.rev, state: { ...state, ...patch } });
    expect((await put({ fields: { a: 1, b: 2, c: 3, d: 4, e: 5 } })).statusCode).toBe(400);
    expect((await put({ comment: "c".repeat(2001) })).statusCode).toBe(400);
    expect(json(await admin.get(route + "/state")).state).toEqual(state);
  });

  it("rejects inverted dates and durations outside the range, and rounds edited durations", async () => {
    const { db, tracker, when, duration, kind } = await setupTracker();
    json(await admin.put(route + "/trackers/study", { ...tracker, durationUnit: "hours" }));
    const payload = entry("study", { fields: { [kind.id]: "Reading" } });
    expect((await admin.post(route + "/log", { ...payload, end: "2026-12-08T08:59", focusMs: 0 })).statusCode).toBe(400);
    expect((await admin.post(route + "/log", { ...payload, focusMs: 26 * MINUTE })).statusCode).toBe(400);
    const { rowId } = json(await admin.post(route + "/log", { ...payload, focusMs: 20 * MINUTE }));
    const { rows } = json(await admin.get(`/api/databases/${db.id}`)).database;
    expect(rows).toMatchObject([{ id: rowId, values: { [when.id]: { start: payload.start, end: payload.end }, [duration.id]: 0.33 } }]);
  });

  it("can add a timestamp column without changing the existing date-only column", async () => {
    const db = await database("Logs");
    const day = await property(db.id, "Date", "date", { includeTime: false });
    const path = route + "/trackers/study";
    const tracker = { name: "Study", databaseId: db.id, whenProperty: day.id };
    expect((await admin.put(path, tracker)).statusCode).toBe(400);
    const columns = `${route}/databases/${db.id}/columns`;
    const { whenProperty, durationProperty } = json(await admin.post(columns, { durationUnit: "minutes", whenProperty: day.id }));
    expect(whenProperty).not.toBe(day.id);
    expect(json(await admin.get(columns)).properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: day.id, config: expect.objectContaining({ includeTime: false }) }),
        expect.objectContaining({ id: whenProperty, config: expect.objectContaining({ includeTime: true }) }),
      ]),
    );
    expect(json(await admin.put(path, { ...tracker, whenProperty, durationProperty })).tracker.whenProperty).toBe(whenProperty);
  });

  it("returns only database properties and title to readers, using database visibility", async () => {
    const alice = await inviteUser(app, admin, account);
    const { db, when } = await setupTracker();
    json(await admin.post(`/api/databases/${db.id}/rows`, { title: "Row" }));
    const path = `/api/databases/${db.id}/properties`;
    expect((await alice.get(path)).statusCode).toBe(404);
    json(await admin.put(`/api/pages/${db.id}/shares`, { userId: await alice.id(), role: "viewer" }));
    expect(json(await alice.get(path))).toEqual({ title: "Logs", properties: expect.arrayContaining([expect.objectContaining({ id: when.id })]) });
  });

  it.each(["member", "guest"])("checks current access on tracker routes for a %s", async (role) => {
    const { db, tracker } = await setupTracker();
    const target = await database("Private projects");
    const relation = await property(db.id, "Project", "relation", { databaseId: target.id });
    let person: Client;
    if (role === "guest") {
      const { url } = json(await admin.post(`/api/pages/${db.id}/guests`, { email: account.email, role: "editor" }));
      person = new Client(app);
      json(await person.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, account));
      expect((await person.post(route + "/templates/work", { workspaceId })).statusCode).toBe(403);
      expect((await person.post(route + "/templates/study", { workspaceId })).statusCode).toBe(403);
    } else {
      person = await inviteUser(app, admin, account);
      json(await admin.put(`/api/pages/${db.id}/shares`, { userId: await person.id(), role: "editor" }));
    }
    const saved = json(await person.put(route + "/trackers/study", { ...tracker, pickers: [{ propertyId: relation.id }] })).tracker;
    const options = `${route}/trackers/study/options/${relation.id}`;
    const totals = `${route}/trackers/study/totals`;
    const columns = `${route}/databases/${db.id}/columns`;
    const context = `${route}/context/${target.id}`;
    expect((await person.get(options)).statusCode).toBe(404);
    expect(json(await person.get(context))).toEqual({ match: null });
    expect(json(await person.get(totals))).toEqual({ today: 0, week: 0 });
    expect(json(await person.get(columns)).title).toBe("Logs");
    json(await admin.put(`/api/pages/${target.id}/shares`, { userId: await person.id(), role: "viewer" }));
    expect(json(await person.get(options)).canCreate).toBe(false);
    expect(json(await person.get(context)).match).toEqual({ trackerId: saved.id, propertyId: relation.id });
    json(await admin.put(`/api/pages/${db.id}/shares`, { userId: await person.id(), role: "viewer" }));
    for (const path of [options, totals, columns]) expect((await person.get(path)).statusCode).toBe(403);
    expect(json(await person.get(context))).toEqual({ match: null });
  });

  it("counts only rows created by the requesting user across a week boundary", async () => {
    const alice = await inviteUser(app, admin, account);
    const { db, tracker, when, duration } = await setupTracker();
    const path = route + "/trackers/study";
    json(await admin.put(`/api/pages/${db.id}/shares`, { userId: await alice.id(), role: "editor" }));
    for (const person of [admin, alice]) json(await person.put(path, tracker));
    async function add(person: Client, day: string, minutes: number) {
      json(
        await person.post(`/api/databases/${db.id}/rows`, {
          title: "Work",
          values: { [when.id]: { start: `${day}T08:00`, end: `${day}T10:00` }, [duration.id]: minutes },
        }),
      );
    }
    await add(admin, "2026-12-06", 11);
    await add(alice, "2026-12-06", 60);
    await add(admin, "2026-12-07", 13);
    await add(alice, "2026-12-07", 70);
    await add(admin, "2026-12-08", 17);
    expect(json(await admin.get(path + "/totals?now=2026-12-06T12:00"))).toEqual({ today: 11, week: 11 });
    expect(json(await admin.get(path + "/totals?now=2026-12-08T12:00"))).toEqual({ today: 17, week: 30 });
    expect(json(await alice.get(path + "/totals?now=2026-12-08T12:00"))).toEqual({ today: 0, week: 70 });
  });

  it("rechecks edit access when logging, even after a tracker was saved", async () => {
    const alice = await inviteUser(app, admin, account);
    const { db, tracker, kind } = await setupTracker();
    const share = (role: string) => admin.put(`/api/pages/${db.id}/shares`, { userId: aliceId, role });
    const aliceId = await alice.id();
    json(await share("viewer"));
    expect((await alice.put(route + "/trackers/study", tracker)).statusCode).toBe(403);
    json(await share("editor"));
    json(await alice.put(route + "/trackers/study", tracker));
    expect(json(await admin.get(route + "/trackers")).trackers).toEqual([]);
    json(await share("viewer"));
    expect((await alice.post(route + "/log", entry("study", { fields: { [kind.id]: "Reading" } }))).statusCode).toBe(403);
    expect(json(await admin.get(`/api/databases/${db.id}`)).database.rows).toEqual([]);
  });
});
