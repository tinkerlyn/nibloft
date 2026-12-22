import { randomUUID } from "node:crypto";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import type { ServerResponse } from "node:http";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  MOBILE_COMMAND_RETENTION_MS,
  mobileCommandResultsSchema,
  mobileDiscoverySchema,
  mobilePersonalPageSchema,
  type MobilePersonalCommand,
  type MobilePersonalFrame,
  type MobilePersonalPage,
  type MobileTimerState,
} from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-expect-error The built-in plugin ships as plain JavaScript with no build step.
import { defaults, initialState, MINUTE, pause, resume, start } from "../plugins/timer/assets/engine.js";
import { advanceCommandRetention } from "../src/mobile/commands/store.js";
import { patchPolicy } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, fingerprint, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { bearer, PATH, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

const web = "/api/plugins/timer";
const discovery = "/api/mobile/discovery";
let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

function json(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

const device = (browser = admin) => signInDevice(anon, browser);
const post = (token: TokenPair, route: string, input: unknown) => anon.post(prefix + route, input, bearer(token.access_token));
const read = (token: TokenPair) => anon.request("GET", prefix + "/timer/state", undefined, bearer(token.access_token));

function timerFrame(page: MobilePersonalPage) {
  const timer = page.changes.flatMap((change) => (change.op === "upsert" && change.frame.kind === "timer" ? [change.frame] : []));
  expect(timer).toHaveLength(1);
  return timer[0]!;
}

async function snapshot(token: TokenPair) {
  const page = mobilePersonalPageSchema.parse(json(await post(token, "/snapshot", { includeTimer: true })));
  expect(page.more).toBe(false);
  return { page, timer: timerFrame(page), incarnation: page.cursor.generation };
}

async function changes(token: TokenPair, previous: MobilePersonalPage, options: { includeTimer?: true; limit?: number } = { includeTimer: true }) {
  const frames: MobilePersonalFrame[] = previous.changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : []));
  return json(await post(token, "/changes", { cursor: previous.cursor, baseline: fingerprint(frames), ...options })) as MobilePersonalPage;
}

type PrefsCommand = Extract<MobilePersonalCommand, { type: "timer.prefs.set" }>;
function prefs(frame: ReturnType<typeof timerFrame>, input: PrefsCommand["payload"]["input"]) {
  return edit("timer.prefs.set", { id: "timer", input }, { prefs: frame.target.fields.prefs!.revision });
}

function pauseCommand(baseRev: number, runningMs: number, id = uuidAt(), dependsOn: string[] = []) {
  return edit("timer.pause", { id, input: { baseRev, runningMs } }, {}, id, dependsOn);
}

function resumeCommand(baseRev: number, pausedMs: number, id = uuidAt(), dependsOn: string[] = []) {
  return edit("timer.resume", { id, input: { baseRev, pausedMs } }, {}, id, dependsOn);
}

function sendRaw(token: TokenPair, incarnation: string, command: MobilePersonalCommand) {
  const route = command.type.split(".")[1]!;
  return post(token, "/timer/" + route, { incarnation, command });
}

async function send(token: TokenPair, incarnation: string, command: MobilePersonalCommand) {
  return mobileCommandResultsSchema.parse(json(await sendRaw(token, incarnation, command))).outcomes[0]!;
}

async function browserStart(browser = admin, at = Date.now() - 10_000, mode: MobileTimerState["mode"] = "stopwatch") {
  const { state: idle } = json(await browser.get(web + "/state"));
  return json(await browser.put(web + "/state", { baseRev: idle.rev, state: start({ ...idle, mode }, at) })).state as MobileTimerState;
}

it("rewrites an idle Timer that follows the old durations and delivers one event for each changed value", async () => {
  const token = await device();
  const idle = initialState();
  const saved = json(await admin.put(web + "/state", { baseRev: idle.rev, state: idle })).state as MobileTimerState;
  const first = await snapshot(token);
  const ownerId = await admin.id();
  const live = vi.spyOn(app.liveEvents, "send");
  const command = prefs(first.timer, { durations: { focus: 50 } });
  const applied = await send(token, first.incarnation, command);
  expect(applied).toMatchObject({ outcome: "applied", target: { fields: { prefs: { value: { durations: { focus: 50 } } } } } });
  expect(await send(token, first.incarnation, command)).toEqual(applied);

  const { state } = json(await admin.get(web + "/state"));
  expect(state).toMatchObject({ status: "idle", rev: saved.rev + 1, writeId: command.id, durations: { ...defaults.durations, focus: 50 } });
  expect(timerFrame(await changes(token, first.page)).value.state).toEqual(state);
  expect(live.mock.calls.filter(([, event]) => event.type === "plugin")).toEqual([
    [ownerId, { type: "plugin", pluginId: "timer", data: { kind: "prefs" } }],
    [ownerId, { type: "plugin", pluginId: "timer", data: { kind: "state", rev: state.rev } }],
  ]);
});

it("preserves the browser preference route's separate state write", async () => {
  const idle = initialState();
  const saved = json(await admin.put(web + "/state", { baseRev: idle.rev, state: idle })).state;
  expect(json(await admin.put(web + "/prefs", { durations: { focus: 50 } }))).toEqual({
    prefs: { ...defaults, durations: { ...defaults.durations, focus: 50 } },
  });
  expect(json(await admin.get(web + "/state")).state).toEqual(saved);
});

it.each(["custom idle", "running", "paused", "same durations"])("keeps the saved Timer state for a preference patch with %s", async (scenario) => {
  const token = await device();
  const idle = initialState();
  const at = Date.now() - 1000;
  const running = start(idle, at);
  const state =
    scenario === "running"
      ? running
      : scenario === "paused"
        ? pause(running, at + 500)
        : scenario === "custom idle"
          ? { ...idle, durations: { ...idle.durations, focus: 22 } }
          : idle;
  const saved = json(await admin.put(web + "/state", { baseRev: idle.rev, state })).state;
  const { timer, incarnation } = await snapshot(token);
  const patch = { sound: false, durations: { focus: scenario === "same durations" ? defaults.durations.focus : 50 } };
  expect(await send(token, incarnation, prefs(timer, patch))).toMatchObject({ outcome: "applied" });
  expect(json(await admin.get(web + "/state")).state).toEqual(saved);
});

it("delivers the browser preference live event and advances the first revision even when values stay the same", async () => {
  const token = await device();
  const first = await snapshot(token);
  expect(first.timer.target.fields.prefs!.revision).toMatch(/^0\./);
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_personal_timer_clocks").pluck().get()).toBe(0);
  const write = vi.fn(() => true);
  const tab = app.liveEvents.connect(await admin.id(), { write } as unknown as ServerResponse);
  try {
    expect(json(await admin.put(web + "/prefs", { sound: defaults.sound }))).toEqual({ prefs: defaults });
    expect(write).toHaveBeenCalledWith('data: {"type":"plugin","pluginId":"timer","data":{"kind":"prefs"}}\n\n');
  } finally {
    tab.disconnect();
  }
  const next = timerFrame(await changes(token, first.page));
  expect(next.value).toEqual(first.timer.value);
  expect(next.target.fields.prefs!.revision).toMatch(/^1\./);
  expect(await send(token, first.incarnation, prefs(first.timer, { sound: false }))).toMatchObject({ outcome: "conflicted", current: next.target });
});

it("refuses a different pause payload with the same applied ID on a fresh session", async () => {
  const a = await device();
  const { incarnation } = await snapshot(a);
  const running = await browserStart();
  const sent = pauseCommand(running.rev, 100);
  expect(await send(a, incarnation, sent)).toMatchObject({ outcome: "applied" });
  const fresh = await device();
  expect(await send(fresh, incarnation, pauseCommand(running.rev, 999, sent.id))).toMatchObject({ outcome: "refused", reason: "id_reused" });
  expect(json(await read(fresh)).state).toMatchObject({ status: "paused", phaseElapsed: 100 });
});

it("looks up Timer receipts per account even when two accounts use the same command ID", async () => {
  const member = await inviteUser(app, admin, { email: "member@example.test", name: "Member", password: "passphrase" });
  const a = await device();
  const b = await device(member);
  const first = await snapshot(a);
  const second = await snapshot(b);
  const command = prefs(first.timer, { sound: false });
  expect(await send(a, first.incarnation, command)).toMatchObject({ outcome: "applied" });
  expect(await send(await device(member), second.incarnation, command)).toMatchObject({ outcome: "refused", reason: "validation" });
  const memberCommand = { ...prefs(second.timer, { notify: false }), id: command.id };
  expect(await send(b, second.incarnation, memberCommand)).toMatchObject({
    outcome: "applied",
    target: { fields: { prefs: { value: { sound: true, notify: false } } } },
  });
  expect(json(await admin.get(web + "/prefs")).prefs).toMatchObject({ sound: false, notify: true });
  expect(json(await member.get(web + "/prefs")).prefs).toMatchObject({ sound: true, notify: false });
});

it("anchors pause and resume to the interval timestamps after browser edits move updatedAt", async () => {
  const token = await device();
  const { incarnation } = await snapshot(token);
  const running = await browserStart(admin, Date.now() - MINUTE);
  const startAt = running.runningSince!;
  const edited = json(await admin.put(web + "/state", { baseRev: running.rev, state: { ...running, comment: "Running", updatedAt: startAt + 30_000 } })).state;
  expect(await send(token, incarnation, pauseCommand(edited.rev, 1000))).toMatchObject({ outcome: "applied" });
  const paused = json(await read(token)).state;
  expect(paused).toMatchObject({ pausedAt: startAt + 1000, phaseElapsed: 1000 });
  const editedPause = json(
    await admin.put(web + "/state", {
      baseRev: paused.rev,
      state: { ...paused, comment: "Paused", updatedAt: paused.pausedAt + 50_000 },
    }),
  ).state;
  expect(await send(token, incarnation, resumeCommand(editedPause.rev, 2000))).toMatchObject({ outcome: "applied" });
  expect(json(await read(token)).state).toMatchObject({ runningSince: paused.pausedAt + 2000, phaseElapsed: 1000 });
});

it.each(["pause", "resume"] as const)("refuses a device %s whose interval puts its instant past the server clock allowance", async (action) => {
  const token = await device();
  const { incarnation } = await snapshot(token);
  const running = await browserStart(admin, Date.now() - 1000);
  const current =
    action === "pause"
      ? running
      : json(
          await admin.put(web + "/state", {
            baseRev: running.rev,
            state: pause(running, running.runningSince! + 500),
          }),
        ).state;
  const command = action === "pause" ? pauseCommand : resumeCommand;
  expect(await send(token, incarnation, command(current.rev, MINUTE * 10))).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(json(await read(token)).state).toEqual(current);
  expect(await send(token, incarnation, command(current.rev, MINUTE * 4))).toMatchObject({ outcome: "applied" });
});

it("bounds device start timestamps while preserving browser state writes", async () => {
  const token = await device();
  const { incarnation } = await snapshot(token);
  const idle = initialState();
  const at = Date.now();
  const future = at + 10 * MINUTE;
  for (const fields of [
    { ...start(idle, at), runningSince: future },
    { ...start(idle, at), phaseStartedAt: future },
    { ...start(idle, at), updatedAt: future },
  ]) {
    const id = uuidAt();
    const input = { baseRev: idle.rev, state: fields };
    expect(await send(token, incarnation, edit("timer.start", { id, input }, {}, id))).toMatchObject({ outcome: "refused", reason: "validation" });
  }
  expect(json(await read(token)).state).toEqual(idle);
  expect(json(await admin.put(web + "/state", { baseRev: idle.rev, state: start(idle, future) })).state.runningSince).toBe(future);
});

it.each(["pomodoro", "countdown"] as const)("requires a phase change or stop before pausing an ended %s phase", async (mode) => {
  const token = await device();
  const { incarnation } = await snapshot(token);
  const running = await browserStart(admin, Date.now() - 40 * MINUTE, mode);
  const phaseLength = (mode === "pomodoro" ? running.durations.focus : running.durations.countdown) * MINUTE;
  for (const runningMs of [phaseLength, 40 * MINUTE]) {
    expect(await send(token, incarnation, pauseCommand(running.rev, runningMs))).toMatchObject({ outcome: "refused", reason: "validation" });
  }
  expect(json(await read(token)).state).toEqual(running);
  expect(await send(token, incarnation, pauseCommand(running.rev, phaseLength - 1))).toMatchObject({ outcome: "applied" });
});

it("accepts a stopwatch pause after the default countdown and focus durations", async () => {
  const token = await device();
  const { incarnation } = await snapshot(token);
  const running = await browserStart(admin, Date.now() - 40 * MINUTE);
  expect(await send(token, incarnation, pauseCommand(running.rev, 40 * MINUTE))).toMatchObject({
    outcome: "applied",
    target: { fields: { state: { value: { status: "paused", phaseElapsed: 40 * MINUTE } } } },
  });
});

it("refuses unknown pause input fields", async () => {
  const token = await device();
  const { incarnation } = await snapshot(token);
  const running = await browserStart();
  const command = pauseCommand(running.rev, 1);
  const input = { ...command.payload.input, updatedAt: Date.now() };
  expect(json(await post(token, "/timer/pause", { incarnation, command: { ...command, payload: { ...command.payload, input } } }), 400).error).toBe(
    "invalid_input",
  );
});

it("requires the Timer replica opt-in to be true or omitted", async () => {
  const token = await device();
  const { page } = await snapshot(token);
  expect(json(await post(token, "/snapshot", { includeTimer: false }), 400).error).toBe("invalid_input");
  expect(json(await post(token, "/changes", { cursor: page.cursor, baseline: fingerprint([timerFrame(page)]), includeTimer: false }), 400).error).toBe(
    "invalid_input",
  );
});

it("replicates all browser preferences, detects stale revisions across two devices and the browser, and keeps old snapshots compatible", async () => {
  const a = await device();
  const b = await device();
  const first = await snapshot(a);
  const second = await snapshot(b);
  expect(first.timer).toMatchObject({ id: "timer", pageId: null, value: { prefs: defaults, state: initialState() } });
  const old = json(await post(b, "/snapshot", {})) as MobilePersonalPage;
  expect(old.changes).toEqual([]);
  expect(timerFrame(await changes(b, old)).value.prefs).toEqual(defaults);

  const fromA = prefs(first.timer, { sound: false, durations: { focus: 41 } });
  const fromB = prefs(second.timer, { notify: false, durations: { short: 7 } });
  const { prefs: browserPrefs } = json(
    await admin.put(web + "/prefs", {
      durations: { focus: 40, short: 8, long: 28, rounds: 6, countdown: 9 },
      autoStartBreaks: false,
      autoStartFocus: true,
      askBeforeSaving: true,
      idleMinutes: 21,
    }),
  );
  const delta = await changes(a, first.page);
  expect(delta.changes[0]).toEqual({ op: "remove", mask: "AQ" });
  const currentA = timerFrame(delta);
  expect(currentA.value.prefs).toEqual(browserPrefs);
  expect(currentA.value.state.durations).toEqual(browserPrefs.durations);
  expect(await send(a, first.incarnation, fromA)).toMatchObject({ outcome: "conflicted", current: currentA.target });
  expect(await send(b, second.incarnation, fromB)).toMatchObject({ outcome: "conflicted", current: timerFrame(await changes(b, second.page)).target });

  const freshB = await snapshot(b);
  const accepted = await send(b, freshB.incarnation, prefs(freshB.timer, fromB.payload.input));
  expect(accepted).toMatchObject({
    outcome: "applied",
    target: { fields: { prefs: { value: { ...browserPrefs, notify: false, durations: { ...browserPrefs.durations, short: 7 } } } } },
  });
  expect(await send(a, first.incarnation, prefs(currentA, fromA.payload.input))).toMatchObject({ outcome: "conflicted" });
  expect(json(await admin.get(web + "/prefs")).prefs).toEqual(timerFrame(await changes(a, delta)).value.prefs);

  // Returning to a previous value still advances its CAS revision.
  json(await admin.put(web + "/prefs", browserPrefs));
  expect(await send(a, first.incarnation, prefs(currentA, { sound: false }))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { prefs: { value: browserPrefs } } },
  });
  expect((await changes(b, old, {})).changes).toEqual([]);
});

it("returns the saved preference result after a lost reply and supports queued bases from earlier preference receipts", async () => {
  const a = await device();
  const b = await device();
  const { timer, incarnation } = await snapshot(a);
  const other = await snapshot(b);
  const ownerId = await admin.id();
  const notifications = vi.spyOn(app.liveEvents, "send");
  const command = prefs(timer, { durations: { countdown: 22 } });
  const next = edit("timer.prefs.set", { id: "timer", input: { notify: false } }, { prefs: { commandId: command.id } }, uuidAt(), [command.id]);
  expect(await send(a, incarnation, next)).toMatchObject({ outcome: "blocked", reason: "dependency_missing" });
  // The client has no result from the first request. The browser then writes a newer value.
  await sendRaw(a, incarnation, command);
  json(await admin.put(web + "/prefs", { durations: { countdown: 33 } }));
  const saved = await send(a, incarnation, command);
  expect(saved).toMatchObject({ outcome: "applied", target: { fields: { prefs: { value: { durations: { countdown: 22 } } } } } });
  const replay = await send(b, incarnation, command);
  expect(replay).toMatchObject({ outcome: "applied", target: { fields: { prefs: { value: { durations: { countdown: 22 } } } } } });
  expect(replay.outcome === "applied" && replay.target.revision).not.toEqual(saved.outcome === "applied" && saved.target.revision);
  expect(await send(b, incarnation, { ...prefs(other.timer, { sound: false }), id: command.id })).toMatchObject({ outcome: "refused", reason: "id_reused" });
  expect(await send(a, incarnation, next)).toMatchObject({ outcome: "conflicted" });
  expect(json(await admin.get(web + "/prefs")).prefs.durations.countdown).toBe(33);

  const fresh = await snapshot(a);
  const first = prefs(fresh.timer, { idleMinutes: 42 });
  const second = edit("timer.prefs.set", { id: "timer", input: { askBeforeSaving: true } }, { prefs: { commandId: first.id } }, uuidAt(), [first.id]);
  const simultaneous = await Promise.all([send(a, incarnation, first), send(a, incarnation, first)]);
  expect(simultaneous[0]).toEqual(simultaneous[1]);
  expect(await send(a, incarnation, second)).toMatchObject({ outcome: "applied" });
  expect(json(await admin.get(web + "/prefs")).prefs).toMatchObject({ idleMinutes: 42, askBeforeSaving: true });
  expect(notifications.mock.calls.filter(([id, event]) => id === ownerId && event.type === "plugin" && event.pluginId === "timer")).toEqual(
    Array.from({ length: 3 }, () => [ownerId, { type: "plugin", pluginId: "timer", data: { kind: "prefs" } }]),
  );
});

it("puts offline pause and resume on the persisted clock timeline and sends the browser's usual live events once", async () => {
  const a = await device();
  const b = await device();
  const running = await browserStart();
  const first = await snapshot(a);
  const second = await snapshot(b);
  const ownerId = await admin.id();
  const live = vi.spyOn(app.liveEvents, "send");

  // A device's wall clock is seven hours fast, and then moves backward between actions.
  // The queue captures monotonic durations and can upload the same envelope minutes later.
  const deviceStart = running.runningSince! + 7 * 3_600_000;
  const devicePause = deviceStart + 1234;
  const deviceWallClockAfterCorrection = devicePause - 10 * 3_600_000 + 5678;
  const pausedByA = pauseCommand(running.rev, devicePause - deviceStart, uuidAt(Date.now() - 120_000));
  const resumedByA = resumeCommand(running.rev + 1, deviceWallClockAfterCorrection - (devicePause - 10 * 3_600_000), uuidAt(Date.now() - 110_000), [
    pausedByA.id,
  ]);
  expect(await send(a, first.incarnation, resumedByA)).toMatchObject({ outcome: "blocked", reason: "dependency_missing" });
  await sendRaw(a, first.incarnation, pausedByA);
  const expectedPaused = { ...pause(running, running.runningSince! + 1234), rev: running.rev + 1, writeId: pausedByA.id };
  expect(json(await admin.get(web + "/state")).state).toEqual(expectedPaused);
  expect(timerFrame(await changes(b, second.page)).value.state).toEqual(expectedPaused);
  expect(json(await read(b)).state).toEqual(expectedPaused);
  expect(await send(b, second.incarnation, pauseCommand(running.rev, 2234))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { state: { value: expectedPaused } } },
  });

  await sendRaw(a, first.incarnation, resumedByA);
  const expectedRunning = { ...resume(expectedPaused, expectedPaused.pausedAt! + 5678), rev: running.rev + 2, writeId: resumedByA.id };
  expect(json(await admin.get(web + "/state")).state).toEqual(expectedRunning);
  expect(timerFrame(await changes(a, first.page)).value.state).toEqual(expectedRunning);
  expect(await send(a, first.incarnation, pausedByA)).toMatchObject({ outcome: "applied", target: { fields: { state: { value: expectedPaused } } } });
  expect(await send(b, second.incarnation, pausedByA)).toMatchObject({ outcome: "applied", target: { fields: { state: { value: expectedPaused } } } });
  expect(
    await send(b, second.incarnation, { ...pausedByA, payload: { ...pausedByA.payload, input: { baseRev: expectedRunning.rev, runningMs: 1 } } }),
  ).toMatchObject({
    outcome: "refused",
    reason: "id_reused",
  });
  expect(await send(a, first.incarnation, resumedByA)).toMatchObject({ outcome: "applied", target: { fields: { state: { value: expectedRunning } } } });
  expect(await send(b, second.incarnation, resumeCommand(expectedPaused.rev, 8000))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { state: { value: expectedRunning } } },
  });
  expect(live.mock.calls.filter(([id, event]) => id === ownerId && event.type === "plugin")).toEqual(
    [expectedPaused, expectedRunning].map(({ rev }) => [ownerId, { type: "plugin", pluginId: "timer", data: { kind: "state", rev } }]),
  );
});

it("conflicts with a browser pause or resume that reached storage first and can resume browser states saved without pausedAt", async () => {
  const a = await device();
  const b = await device();
  const running = await browserStart();
  const first = await snapshot(a);
  const other = await snapshot(b);
  const at = running.runningSince! + 1100;
  const { pausedAt: _, ...legacyPause } = pause(running, at);
  const saved = json(await admin.put(web + "/state", { baseRev: running.rev, state: legacyPause })).state;
  expect(timerFrame(await changes(a, first.page)).value.state).toEqual(saved);
  expect(await send(b, other.incarnation, pauseCommand(running.rev, 1800))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { state: { value: saved } } },
  });

  const mobileResume = resumeCommand(saved.rev, 1500);
  const webResume = resume(saved, at + 2000);
  const webWon = json(await admin.put(web + "/state", { baseRev: saved.rev, state: webResume })).state;
  expect(await send(a, first.incarnation, mobileResume)).toMatchObject({ outcome: "conflicted", current: { fields: { state: { value: webWon } } } });
  expect(json(await admin.put(web + "/state", { baseRev: saved.rev, state: webResume }), 409)).toMatchObject({ error: "timer_conflict", state: webWon });

  const pausedAgain = { ...legacyPause, updatedAt: running.sessionStart! - 1000 };
  const legacy = json(await admin.put(web + "/state", { baseRev: webWon.rev, state: pausedAgain })).state;
  expect(await send(b, first.incarnation, resumeCommand(legacy.rev, 2200))).toMatchObject({ outcome: "applied" });
  expect(json(await read(a)).state.runningSince).toBe(running.sessionStart! + 2200);
});

it("keeps the replay cutoff when maintenance prunes Timer receipts from a retired device", async () => {
  const token = await device();
  const { session } = json(await anon.request("GET", PATH + "/current", undefined, bearer(token.access_token)));
  const { timer, incarnation } = await snapshot(token);
  const issuedAt = Date.now() - 10_000;
  const command = { ...prefs(timer, { sound: false }), id: uuidAt(issuedAt) };
  expect(await send(token, incarnation, command)).toMatchObject({ outcome: "applied" });
  app.db.$client.prepare("DELETE FROM mobile_device_sessions WHERE id = ?").run(session.id);
  const { count } = app.db.$client.prepare("SELECT count(*) AS count FROM mobile_personal_timer_writes").get() as { count: number };
  expect(count).toBe(1);
  app.db.transaction((tx) => advanceCommandRetention(tx, issuedAt + MOBILE_COMMAND_RETENTION_MS));
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_personal_timer_writes").pluck().get()).toBe(0);
  const other = await device();
  const { timer: current } = await snapshot(other);
  expect(await send(other, incarnation, { ...prefs(current, { sound: true }), id: command.id })).toMatchObject({ outcome: "refused", reason: "expired" });
  expect(json(await admin.get(web + "/prefs")).prefs.sound).toBe(false);
});

it.each(["admin", "member", "guest"] as const)("limits a %s to their own Timer, including preference revisions and live events", async (role) => {
  const member = () => inviteUser(app, admin, { email: "member@example.test", name: "Member", password: "passphrase" });
  let browser = admin;
  if (role === "member") browser = await member();
  if (role === "guest") {
    const page = await admin.createPage(await admin.personalWorkspace(), "Shared");
    const email = "guest@example.test";
    const { url } = json(await admin.post(`/api/pages/${page}/guests`, { email, role: "viewer" }));
    browser = new Client(app);
    json(await browser.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, { email, name: "Guest", password: "passphrase" }));
  }
  const otherBrowser = role === "admin" ? await member() : admin;
  const ownerId = await browser.id();
  expect(json(await browser.get("/api/auth/me")).user.role).toBe(role);
  json(await otherBrowser.put(web + "/prefs", { durations: { focus: 97 } }));
  const other = await snapshot(await device(otherBrowser));
  const token = await device(browser);
  const running = await browserStart(browser);
  const { timer, incarnation } = await snapshot(token);
  const live = vi.spyOn(app.liveEvents, "send");
  expect(timer.value).toEqual({ prefs: defaults, state: running });
  expect(await send(token, incarnation, prefs(other.timer, { sound: false }))).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(await send(token, incarnation, prefs(timer, { durations: { rounds: 8 } }))).toMatchObject({ outcome: "applied" });
  expect(await send(token, incarnation, pauseCommand(running.rev, 12))).toMatchObject({ outcome: "applied" });
  expect(await send(token, incarnation, resumeCommand(running.rev + 1, 340))).toMatchObject({ outcome: "applied" });
  expect(json(await browser.get(web + "/prefs")).prefs.durations.rounds).toBe(8);
  expect(json(await browser.get(web + "/state")).state).toMatchObject({ status: "running", rev: running.rev + 2 });
  expect(json(await otherBrowser.get(web + "/prefs")).prefs).toEqual(other.timer.value.prefs);
  expect(json(await otherBrowser.get(web + "/state")).state).toEqual(other.timer.value.state);
  expect(live.mock.calls.filter(([, event]) => event.type === "plugin").map(([id]) => id)).toEqual([ownerId, ownerId, ownerId]);
});

it.each(["revoked_at", "expires_at", "access_expires_at"] as const)("denies new writes and receipt replay when %s ends the session", async (field) => {
  const token = await device();
  const { session } = json(await anon.request("GET", PATH + "/current", undefined, bearer(token.access_token)));
  const { timer, incarnation } = await snapshot(token);
  const applied = prefs(timer, { sound: false });
  expect(await send(token, incarnation, applied)).toMatchObject({ outcome: "applied" });
  app.db.$client.prepare(`UPDATE mobile_device_sessions SET ${field} = ? WHERE id = ?`).run(Date.now() - 1, session.id);
  const error = { revoked_at: "session_revoked", expires_at: "session_expired", access_expires_at: "access_token_expired" }[field];
  for (const command of [applied, pauseCommand(0, 100), resumeCommand(0, 100)]) {
    expect(json(await sendRaw(token, incarnation, command), 401).error).toBe(error);
  }
  expect(json(await post(token, "/snapshot", { includeTimer: true }), 401).error).toBe(error);
  expect(json(await admin.get(web + "/prefs")).prefs.sound).toBe(false);
});

it("rechecks live session rights inside Timer writes after request admission", async () => {
  const token = await device();
  const { session } = json(await anon.request("GET", PATH + "/current", undefined, bearer(token.access_token)));
  const { timer, incarnation } = await snapshot(token);
  const transaction = app.db.transaction.bind(app.db);
  const spy = vi.spyOn(app.db, "transaction").mockImplementationOnce((operation, config) => {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), session.id);
    return transaction(operation, config);
  });
  expect(json(await sendRaw(token, incarnation, prefs(timer, { sound: false })), 401).error).toBe("session_revoked");
  expect(spy).toHaveBeenCalled();
  expect(json(await admin.get(web + "/prefs")).prefs).toEqual(defaults);
});

it("requires a fresh signed preference base and well-formed self-account input", async () => {
  const token = await device();
  const { timer, incarnation } = await snapshot(token);
  const command = prefs(timer, { sound: false });
  expect(await send(token, incarnation, { ...command, base: {} })).toMatchObject({ outcome: "refused", reason: "validation" });
  const signed = command.base.prefs as string;
  const forged = signed.slice(0, -1) + (signed.endsWith("0") ? "1" : "0");
  expect(await send(token, incarnation, { ...command, id: uuidAt(), base: { prefs: forged } })).toMatchObject({ outcome: "refused", reason: "validation" });
  for (const input of [
    { durations: { focus: 0 } },
    { durations: { short: 121 } },
    { durations: { long: 241 } },
    { durations: { rounds: 13 } },
    { durations: { countdown: 1441 } },
    { idleMinutes: 1441 },
  ]) {
    expect(await send(token, incarnation, prefs(timer, input))).toMatchObject({ outcome: "refused", reason: "validation" });
    expect(json(await admin.put(web + "/prefs", input), 400).error).toBe("timer_input");
  }
  for (const input of [{ sound: "false" }, { durations: { rounds: 1.5 } }, { durations: { wrong: 1 } }, { userId: "another-user", sound: false }]) {
    expect(json(await post(token, "/timer/prefs", { incarnation, command: { ...command, payload: { id: "timer", input } } }), 400).error).toBe("invalid_input");
  }
  expect(json(await post(token, "/commands", { incarnation, commands: [command] }), 400).error).toBe("invalid_input");
  expect(json(await admin.get(web + "/prefs")).prefs).toEqual(defaults);
});

it("bounds Timer envelopes and elapsed inputs and requires the right source state", async () => {
  const token = await device();
  const { timer, incarnation } = await snapshot(token);
  expect(await send(token, incarnation, pauseCommand(0, 0))).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(await send(token, incarnation, resumeCommand(0, 0))).toMatchObject({ outcome: "refused", reason: "validation" });
  const running = await browserStart();
  expect(await send(token, incarnation, resumeCommand(running.rev, 0))).toMatchObject({ outcome: "refused", reason: "validation" });
  const command = pauseCommand(running.rev, 1);
  expect(await send(token, incarnation, { ...command, payload: { ...command.payload, id: uuidAt() } })).toMatchObject({
    outcome: "refused",
    reason: "validation",
  });
  expect(await send(token, incarnation, { ...pauseCommand(running.rev, 1), base: { prefs: timer.target.fields.prefs!.revision } })).toMatchObject({
    outcome: "refused",
    reason: "validation",
  });
  expect(await send(token, incarnation, pauseCommand(running.rev, 8_640_000_000_000_000))).toMatchObject({ outcome: "refused", reason: "validation" });
  for (const runningMs of [-1, 1.5, 8_640_000_000_000_001]) {
    const invalid = { ...command, payload: { ...command.payload, input: { baseRev: running.rev, runningMs } } };
    expect(json(await sendRaw(token, incarnation, invalid), 400).error).toBe("invalid_input");
  }
  const negativePause = resumeCommand(running.rev, 0);
  negativePause.payload.input.pausedMs = -1;
  expect(json(await sendRaw(token, incarnation, negativePause), 400).error).toBe("invalid_input");
  expect(json(await sendRaw(token, incarnation, { ...command, payload: { ...command.payload, input: { baseRev: -1, runningMs: 1 } } }), 400).error).toBe(
    "invalid_input",
  );

  for (const route of ["pause", "resume", "prefs"]) {
    expect(json(await post(token, "/timer/" + route, { incarnation, command, padding: "x".repeat(24 * 1024) }), 413).error).toBe("payload_too_large");
  }
  expect(json(await post(token, "/timer/resume", { incarnation, command }), 400).error).toBe("invalid_input");
  expect(json(await sendRaw(token, "7".repeat(32), pauseCommand(running.rev, 1)), 409).error).toBe("commands_reset");
  expect(await send(token, incarnation, pauseCommand(running.rev, 0))).toMatchObject({ outcome: "applied" });
  expect(await send(token, incarnation, pauseCommand(running.rev + 1, 0))).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(json(await read(token)).state).toMatchObject({ status: "paused", rev: running.rev + 1 });
});

it("advertises Timer sync additively and withdraws its frame and write access when the plugin is disabled", async () => {
  const token = await device();
  const { page, timer, incarnation } = await snapshot(token);
  const reply = json(await anon.get(discovery));
  expect(mobileDiscoverySchema.parse(reply).operations.personal).toMatchObject({ timer: true, timerSync: true, timerLogDestination: true });
  delete reply.operations.personal.timerSync;
  delete reply.operations.personal.timerLogDestination;
  expect(mobileDiscoverySchema.parse(reply).operations.personal).toMatchObject({ timer: true });
  expect(mobileDiscoverySchema.parse(reply).operations.personal?.timerSync).toBeUndefined();
  expect(mobileDiscoverySchema.parse(reply).operations.personal?.timerLogDestination).toBeUndefined();
  const command = prefs(timer, { sound: false });
  expect(await send(token, incarnation, command)).toMatchObject({ outcome: "applied" });
  const staged = await changes(token, page, { includeTimer: true, limit: 1 });
  expect(staged.more).toBe(true);
  expect(json(await post(token, "/changes", { cursor: staged.cursor, includeTimer: true }), 400).error).toBe("invalid_input");
  json(await admin.patch("/api/admin/plugins/timer", { enabled: false }));
  expect(json(await anon.get(discovery)).operations.personal).toMatchObject({ timer: false, timerSync: false, timerLogDestination: false });
  expect(json(await post(token, "/changes", { cursor: staged.cursor }), 409)).toMatchObject({ error: "personal_reset", reason: "access_changed" });
  expect((await changes(token, page)).changes).toEqual([{ op: "remove", mask: "AQ" }]);
  expect(await send(token, incarnation, command)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(await send(token, incarnation, pauseCommand(0, 100))).toMatchObject({ outcome: "refused", reason: "no_permission" });
  json(await admin.patch("/api/admin/plugins/timer", { enabled: true }));
  expect((await snapshot(token)).timer.value.prefs.sound).toBe(false);
});

it.each(["account", "instance"] as const)("enforces a live %s Timer switch through revocation, sync and reconnect", async (kind) => {
  const member = await inviteUser(app, admin, { name: "Timer member", email: "timer-member@example.test", password: "passphrase" });
  const memberId = await member.id();
  const scope = kind === "account" ? { kind, id: memberId } : { kind };
  const token = await device(member);
  const other = await device(admin);
  const running = await browserStart(member);
  const { timer, incarnation } = await snapshot(token);
  const applied = prefs(timer, { sound: false });
  const receipt = await send(token, incarnation, applied);
  expect(receipt.outcome).toBe("applied");
  const stale = pauseCommand(running.rev - 1, 200);
  const conflict = await send(token, incarnation, stale);
  expect(conflict).toMatchObject({ outcome: "conflicted", current: { fields: { state: { value: running } } } });
  const search = edit("savedSearch.create", { id: randomUUID(), name: "Personal search", query: "", filters: {} });
  expect(json(await post(token, "/commands", { incarnation, commands: [search] })).outcomes[0].outcome).toBe("applied");
  const flags = { includeTimer: true, includeSavedSearches: true } as const;
  const cached = mobilePersonalPageSchema.parse(json(await post(token, "/snapshot", flags)));
  const frames = cached.changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : []));
  expect(frames.map(({ kind }) => kind)).toEqual(["timer", "savedSearch"]);
  const next = prefs(timerFrame(cached), { notify: false });
  const nextReceipt = await send(token, incarnation, next);
  expect(nextReceipt.outcome).toBe("applied");
  const fresh = prefs(timerFrame(await changes(token, cached, flags)), { idleMinutes: 45 });
  const delta = await changes(token, cached, { ...flags, limit: 1 });
  expect(delta.more).toBe(true);
  const second = await device(member);
  const staged = json(await post(second, "/snapshot", { ...flags, limit: 1 }));
  expect(staged.more).toBe(true);

  patchPolicy(app.db, scope, 0, { features: { plugins: false } });
  for (const [connection, route, cursor] of [[token, "/changes", delta.cursor], [second, "/snapshot", staged.cursor]] as const) {
    expect(json(await post(connection, route, { cursor }), 409)).toMatchObject({ error: "personal_reset", reason: "access_changed" });
  }
  const removed = await changes(token, cached, flags);
  expect(removed.changes).toEqual([{ op: "remove", mask: "AQ" }]);
  // The account-scoped protocol starts from the same instance capabilities for every account.
  expect(json(await anon.get(discovery)).operations.personal.timerSync).toBe(kind === "account");
  expect((await read(other)).statusCode).toBe(kind === "account" ? 200 : 403);
  const reconnected = await device(member);
  const denied = await post(reconnected, "/snapshot", flags);
  expect(denied.headers["cache-control"]).toBe("private, no-store");
  expect(json(denied).changes).toMatchObject([{ op: "upsert", frame: { kind: "savedSearch", id: search.payload.id } }]);
  for (const response of [
    await read(token),
    await read(reconnected),
    await member.get(web + "/state"),
    await member.get(web + "/prefs"),
    await anon.request("GET", prefix + "/timer/trackers", undefined, bearer(reconnected.access_token)),
    await sendRaw(token, incarnation, applied),
    await sendRaw(reconnected, incarnation, next),
    await sendRaw(token, incarnation, fresh),
    await sendRaw(token, incarnation, stale),
  ]) {
    expect(json(response, 403)).toMatchObject({ error: "plugins_off" });
    expect(response.headers["cache-control"]).toBe("private, no-store");
  }

  patchPolicy(app.db, scope, 1, { features: { plugins: null } });
  const recovered = json(await post(token, "/changes", { ...flags, cursor: removed.cursor, baseline: fingerprint([frames[1]!]) }));
  expect(timerFrame(recovered).value).toMatchObject({ state: running, prefs: { sound: false, notify: false } });
  expect(await send(token, incarnation, applied)).toEqual(receipt);
  expect(await send(token, incarnation, stale)).toEqual(conflict);
  expect(await send(reconnected, incarnation, next)).toMatchObject({ outcome: "applied", target: { fields: { prefs: { value: { notify: false } } } } });
  expect(await send(token, incarnation, fresh)).toMatchObject({ outcome: "applied", target: { fields: { prefs: { value: { idleMinutes: 45 } } } } });
});
