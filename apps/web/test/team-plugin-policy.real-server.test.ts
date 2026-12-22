import { afterEach, expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
// @ts-expect-error The built-in plugin runs as plain JavaScript.
import { createTimer } from "../../server/plugins/timer/assets/model.js";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { teams, teamMembers } from "../../server/src/db/schema";
import { patchPolicy } from "../../server/src/policy";
import { revokeTeamAccess } from "../../server/src/machine/team-access";
import { inviteUser, makeApp, setupAdmin } from "../../server/test/helpers";
import { api } from "../src/lib/api";
import { claimOfflineData, flush, resolveQueuedRefusal, sendOrQueue } from "../src/lib/offline";
import { readJournal } from "../src/lib/offline-journal";
import {
  endPolicySession,
  refreshClientPolicy,
  startPolicySession,
  suspendWorkspacePluginPolicies,
  trackWorkspacePolicy,
  waitForClientPolicy,
} from "../src/lib/client-policy";
import { activateClient, appWidgets, capturePluginAccess, pagePanels, setEnabledPlugins, type ClientPluginApi } from "../src/plugins/registry";

const auth = vi.hoisted(() => ({ id: "" }));
vi.mock("../src/lib/session", () => ({
  getSessionUser: () => (auth.id ? { id: auth.id, name: "Member", role: "member" } : null),
  useSession: vi.fn(),
}));
vi.mock("../src/components/ui", () => ({ Modal: () => null, Button: () => null }));

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  endPolicySession();
  setEnabledPlugins([]);
  vi.unstubAllGlobals();
});

it("refreshes team controls and preserves the durable Timer destination through tracker reuse and removal", async () => {
  const app = await makeApp();
  cleanup.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const admin = await setupAdmin(app);
  const enableRating = await admin.patch("/api/admin/plugins/rating", { enabled: true });
  expect(enableRating.statusCode, enableRating.body).toBe(200);
  const member = await inviteUser(app, admin, { email: "tester@example.test", name: "Tester", password: "example-test-password" });
  const adminId = await admin.id();
  auth.id = await member.id();
  const scope = { kind: "team", id: "fixture-team" } as const;
  app.db.insert(teams).values({ id: scope.id, name: "Team" }).run();
  app.db
    .insert(teamMembers)
    .values([
      { teamId: scope.id, userId: adminId, role: "owner" },
      { teamId: scope.id, userId: auth.id, role: "member" },
    ])
    .run();
  const ok = (reply: { statusCode: number; body: string; json: () => unknown }) => {
    expect(reply.statusCode, reply.body).toBe(200);
    return reply.json();
  };
  const created = await admin.post(`/api/teams/${scope.id}/workspaces`, { name: "Shared workspace" });
  expect(created.statusCode, created.body).toBe(200);
  const team: string = created.json().workspace.id;
  const personal = await member.personalWorkspace();
  const grant = () => admin.put(`/api/workspaces/${team}/members`, { userId: auth.id, role: "editor" });
  ok(await grant());
  const makeTracker = async (workspaceId: string) => {
    const created = await member.post("/api/databases", { workspaceId, title: "Log" });
    expect(created.statusCode, created.body).toBe(200);
    const databaseId: string = created.json().database.id;
    const columns = await member.post(`/api/plugins/timer/databases/${databaseId}/columns`, { durationUnit: "minutes" });
    expect(columns.statusCode, columns.body).toBe(200);
    return { databaseId, name: "Tracker", ...columns.json() };
  };
  const [teamTracker, personalTracker] = await Promise.all([makeTracker(team), makeTracker(personal)]);
  const timer = "/api/plugins/timer";
  ok(await member.put(`${timer}/trackers/focus`, teamTracker));

  const network = { onLine: true };
  const storage = new Map<string, string>();
  const requests: string[] = [];
  const boundPosts: string[] = [];
  let beforeLog: { entryId: string; update: () => Promise<void> } | undefined;
  vi.stubGlobal("navigator", {
    get onLine() {
      return network.onLine;
    },
    locks: { request: async (_name: string, ...args: unknown[]) => (args.at(-1) as () => unknown)() },
  });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", hasFocus: () => true }));
  vi.stubGlobal("location", { origin: "http://localhost" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (!network.onLine) throw new TypeError("Offline fixture");
    requests.push(path);
    if (path === `${timer}/log/bound`) {
      const { entryId } = JSON.parse(String(init?.body));
      boundPosts.push(entryId);
      if (beforeLog && beforeLog.entryId === entryId) {
        const { update } = beforeLog;
        beforeLog = undefined;
        await update();
      }
    }
    const reply = await member.request(init?.method ?? "GET", path, init?.body, Object.fromEntries(new Headers(init?.headers)));
    const headers = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) if (typeof value === "string") headers.set(name, value);
    return new Response(reply.body || null, { status: reply.statusCode, headers });
  });
  startPolicySession(auth.id, false);
  cleanup.push(trackWorkspacePolicy(team), trackWorkspacePolicy(personal));
  await waitForClientPolicy();
  const { plugins } = await api<{ plugins: { id: string; enabled: boolean }[] }>("/plugins");
  setEnabledPlugins(plugins.filter(({ enabled }) => enabled).map(({ id }) => id));
  let sdk!: ClientPluginApi;
  await activateClient({ id: "timer" }, (client) => {
    sdk = client;
    sdk.registerAppWidget(() => null);
    sdk.registerPagePanel({ label: "Timer fixture", render: () => null });
  });
  const panelIds = (workspace: string, pageId: string) => pagePanels(workspace, pageId).map(({ id }) => id);
  const availableInTeam = capturePluginAccess("timer", team, teamTracker.databaseId);
  expect(availableInTeam()).toBe(true);

  const setPolicy = (revision: number, patch: unknown) => patchPolicy(app.db, scope, revision, patch, (id) => app.plugins.isInstalled(id));
  setPolicy(0, { pluginAllowlist: [] });
  const entry = {
    entryId: "queued:01",
    trackerId: "focus",
    mode: "stopwatch",
    start: "2026-12-08T09:00",
    end: "2026-12-08T09:25",
    now: "2026-12-08T09:25",
    focusMs: 25 * 60_000,
    fields: {},
    comment: "Team entry",
    destination: { accountId: auth.id, workspaceId: team, databaseId: teamTracker.databaseId },
  };
  const replay = () => sdk.fetch("/log", { method: "POST", body: entry });
  const otherAccount = await admin.post(`${timer}/log/bound`, entry);
  expect(otherAccount.statusCode, otherAccount.body).toBe(404);
  network.onLine = false;
  suspendWorkspacePluginPolicies();
  expect(panelIds(team, teamTracker.databaseId)).toEqual([]);
  await expect(replay()).rejects.toMatchObject({ code: "offline" });
  network.onLine = true;
  const reconnect = refreshClientPolicy();
  await expect(replay()).rejects.toMatchObject({ code: "plugins_off", message: t("policy.pluginsOff") });
  await reconnect;
  expect(requests).not.toContain(`${timer}/log`);
  expect(availableInTeam()).toBe(false);
  expect(panelIds(personal, personalTracker.databaseId)).toEqual(["timer"]);
  expect(appWidgets().map(([id]) => id)).toEqual(["timer"]);
  expect((await sdk.fetch("/state")).ok).toBe(true);

  setPolicy(1, { pluginAllowlist: ["timer"], features: { plugins: false } });
  await refreshClientPolicy();
  expect(panelIds(team, teamTracker.databaseId)).toEqual([]);
  setPolicy(2, { features: { plugins: null } });
  await refreshClientPolicy();
  expect(panelIds(team, teamTracker.databaseId)).toEqual(["timer"]);
  expect(availableInTeam()).toBe(false);

  ok(await member.put(`${timer}/trackers/focus`, personalTracker));
  setPolicy(3, { pluginAllowlist: [] });
  const response = await sdk.fetch("/log", {
    method: "POST",
    body: {
      ...entry,
      entryId: "personal:01",
      comment: "New personal entry",
      destination: { accountId: auth.id, workspaceId: personal, databaseId: personalTracker.databaseId },
    },
  });
  expect(response.ok, await response.text()).toBe(true);
  expect(requests.lastIndexOf(`/api/auth/workspaces/${personal}/policy`)).toBeLessThan(requests.indexOf(`${timer}/log`));
  expect((await member.get(`/api/databases/${teamTracker.databaseId}`)).json().database.rows).toHaveLength(0);
  expect((await member.get(`/api/databases/${personalTracker.databaseId}`)).json().database.rows).toHaveLength(1);

  setPolicy(4, { pluginAllowlist: null });
  await refreshClientPolicy();
  expect(panelIds(team, teamTracker.databaseId)).toEqual(["timer"]);
  ok(await admin.delete(`/api/workspaces/${team}/members/${auth.id}`));
  await refreshClientPolicy();
  expect(panelIds(team, teamTracker.databaseId)).toEqual([]);
  expect(panelIds(personal, personalTracker.databaseId)).toEqual(["timer"]);
  ok(await grant());
  await refreshClientPolicy();
  expect(panelIds(team, teamTracker.databaseId)).toEqual(["timer"]);

  const database = `/api/databases/${teamTracker.databaseId}`;
  const stars = await member.post(`${database}/properties`, { name: "Rating", type: "plugin", config: { plugin: { id: "rating", type: "stars" } } });
  expect(stars.statusCode, stars.body).toBe(200);
  const column: string = stars.json().property.id;
  const row = await member.post(`${database}/rows`, { title: "Keep rating draft" });
  expect(row.statusCode, row.body).toBe(200);
  const rowId: string = row.json().row.id;
  const rowPath = `${database}/rows/${rowId}`;
  await claimOfflineData(auth.id);
  await api(`/pages/${rowId}?offline-access=1`);
  network.onLine = false;
  suspendWorkspacePluginPolicies();
  await expect(sendOrQueue(rowPath.slice(4), { values: { [column]: "4" } }, "rating")).resolves.toBeNull();
  setPolicy(5, { pluginAllowlist: ["timer"] });
  network.onLine = true;
  await flush(true);
  expect(requests).not.toContain(rowPath);
  const refusal = readJournal(auth.id).changes[0]?.refusal;
  expect(refusal).toEqual({ code: "plugins_off", retryAt: undefined });
  expect((await member.get(rowPath)).json().row.values[column]).toBeNull();
  setPolicy(6, { pluginAllowlist: ["timer", "rating"] });
  await refreshClientPolicy();
  resolveQueuedRefusal(refusal!, true);
  await flush();
  expect(readJournal(auth.id).changes).toHaveLength(0);
  expect((await member.get(rowPath)).json().row.values[column]).toBe("4");

  ok(await member.put(`${timer}/trackers/focus`, teamTracker));
  await expect(sdk.timerDrafts!.destination(teamTracker.databaseId, undefined, AbortSignal.timeout(8000))).resolves.toEqual(entry.destination);
  const saved = () => JSON.parse(storage.get(`nibloft-timer:${auth.id}:snapshot`)!);
  const user = { id: auth.id, name: "Tester", role: "member" };
  let model = createTimer(sdk, user);
  let unmount = model.mount();
  cleanup.push(() => unmount());
  const reload = async () => {
    unmount();
    model = createTimer(sdk, user);
    unmount = model.mount();
    await model.refreshTrackers();
  };
  const reconnectTimer = async () => {
    network.onLine = true;
    window.dispatchEvent(new Event("online"));
    await model.refreshTrackers();
  };
  const moveClock = vi.spyOn(Date, "now");
  cleanup.push(() => moveClock.mockRestore());
  let elapsed = Date.now();
  const offlineStop = async (comment?: string) => {
    await model.refreshTrackers();
    await model.command("track", { id: "focus" });
    await model.command("start", "stopwatch");
    if (comment) model.editComment(comment);
    network.onLine = false;
    elapsed += 120_000;
    moveClock.mockReturnValue(elapsed);
    await model.command("stop");
    return saved().queue.at(-1);
  };
  const teamDraft = await offlineStop("Retained offline draft");
  expect(teamDraft).toMatchObject({ entry: { comment: "Retained offline draft" }, destination: entry.destination });
  expect(teamDraft.recovery).toBeUndefined();
  setPolicy(7, { pluginAllowlist: [] });
  await reconnectTimer();
  expect(saved().queue[0]).toMatchObject({ entry: teamDraft.entry, lock: "plugins_off" });
  expect(model.current().queue[0]).toMatchObject({ locked: true, reason: "pluginsOff" });
  ok(await member.put(`${timer}/trackers/focus`, personalTracker));
  setPolicy(8, { pluginAllowlist: ["timer", "rating"] });
  network.onLine = false;
  await reload();
  await reconnectTimer();
  expect(saved().queue[0].entry).toEqual(teamDraft.entry);
  expect(model.current().queue[0]).toMatchObject({ locked: true });
  expect(model.current().queue[0].entry).toBeUndefined();
  expect((await member.get(`/api/databases/${personalTracker.databaseId}`)).json().database.rows).toHaveLength(1);

  const personalDraft = await offlineStop("Personal offline entry");
  expect(personalDraft.destination.databaseId).toBe(personalTracker.databaseId);
  // Change the destination after the SDK's workspace policy read, immediately before dispatch.
  beforeLog = {
    entryId: personalDraft.entry.entryId,
    update: async () => {
      ok(await member.put(`${timer}/trackers/focus`, teamTracker));
    },
  };
  await reconnectTimer();
  expect(saved().queue.map(({ entry }: { entry: { comment: string } }) => entry.comment)).not.toContain("Retained offline draft");
  expect(saved().queue).toEqual([expect.objectContaining({ entry: personalDraft.entry, lock: "access" })]);
  expect((await member.get(`/api/databases/${teamTracker.databaseId}`)).json().database.rows).toHaveLength(2); // Rating row and the original team log.
  expect((await member.get(`/api/databases/${personalTracker.databaseId}`)).json().database.rows).toHaveLength(1);

  const mixed = await offlineStop("Mixed log comment");
  const isolated = await offlineStop();
  expect(mixed.recovery).toBeUndefined();
  expect(mixed.entry.comment).toBe("Mixed log comment");
  expect(isolated.recovery).toMatchObject({ workspaceId: team, teamId: scope.id });
  app.db.transaction((tx) => {
    revokeTeamAccess(tx, scope.id, auth.id, "tester@example.test");
    app.db.$client.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").run(scope.id, auth.id);
  });
  await reload();
  await reconnectTimer();
  expect(boundPosts).not.toContain(mixed.entry.entryId);
  expect(boundPosts).not.toContain(isolated.entry.entryId);
  expect(model.current().queue.find(({ id }: { id: string }) => id === isolated.entry.entryId)).toMatchObject({
    locked: true,
    reason: "draftLocked",
    recoverable: true,
  });
  await model.review(isolated.entry.entryId, null);
  expect(saved().queue.find(({ entry }: { entry: { entryId: string } }) => entry.entryId === isolated.entry.entryId).entry).toEqual(isolated.entry);
  const recover = vi.fn();
  await model.recover(mixed.entry.entryId, "request", recover);
  await model.recover(isolated.entry.entryId, "recover", recover);
  expect(recover).not.toHaveBeenCalled();
  await model.recover(isolated.entry.entryId, "request", recover);
  const review = ok(await admin.post("/api/auth/draft-recovery/review", { teamId: scope.id })) as { requests: { requestId: string }[] };
  expect(review.requests).toHaveLength(1);
  ok(await admin.post("/api/auth/draft-recovery/decide", { teamId: scope.id, requestId: review.requests[0]!.requestId, decision: "approved" }));
  await model.recover(isolated.entry.entryId, "recover", recover);
  await reload();
  await model.recover(isolated.entry.entryId, "recover", recover);
  expect(recover).toHaveBeenCalledExactlyOnceWith("2 min");
  expect(saved().queue).toContainEqual(expect.objectContaining({ entry: isolated.entry, recovered: true }));

  const legacy = { ...mixed.entry, entryId: "legacy:unbound" };
  const snapshot = saved();
  storage.set(`nibloft-timer:${auth.id}:snapshot`, JSON.stringify({ ...snapshot, queue: [...snapshot.queue, { entry: legacy }] }));
  ok(await member.put(`${timer}/trackers/focus`, personalTracker));
  await reload();
  await reconnectTimer();
  expect((await member.get(`/api/databases/${personalTracker.databaseId}`)).json().database.rows).toHaveLength(2);
  expect(saved().queue.map(({ entry }: { entry: { entryId: string } }) => entry.entryId)).toEqual([
    mixed.entry.entryId,
    isolated.entry.entryId,
    legacy.entryId,
  ]);
  expect(model.current().queue.every((draft: { locked: boolean }) => draft.locked)).toBe(true);

  app.db.insert(teamMembers).values({ teamId: scope.id, userId: auth.id, role: "member" }).run();
  ok(await grant());
  ok(await member.put(`${timer}/trackers/focus`, teamTracker));
  await reconnectTimer();
  expect(saved().queue.map(({ entry }: { entry: { entryId: string } }) => entry.entryId)).toEqual([legacy.entryId]);
  expect((await member.get(`/api/databases/${teamTracker.databaseId}`)).json().database.rows).toHaveLength(4);
}, 25_000);
