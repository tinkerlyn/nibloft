import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { dateTimeFormat, intlLocale, type Locale } from "../../reuse/i18n";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mobileCommandBatchSchema, type MobileCommandOutcome } from "../../reuse/account";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeFiles, nodeSql } from "../../../test/storage/node-driver";
import { ConnectionError } from "../../connection/errors";
import { SpaceAdminStore } from "../../spaces/store";
import type { Replica } from "../../storage";
import { ReplicaManager } from "../../storage/manager";
import { replicaMigrations } from "../../storage/migrations";
import { accountFormatting, defaults, fields, readerEdits, readServerField, type ObservedPreferences, type PreferenceCommand } from "./model";
import { SqlitePreferences } from "./queue";
import { preferenceApi, preferenceCommandId, PreferenceSync, type AccountRequest } from "./sync";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const revision = (clock = 0) => `1.${clock}.${"a".repeat(64)}.${"b".repeat(64)}`;
const snapshot = (lineage = "device-1", incarnation = "a".repeat(32)): ObservedPreferences => ({
  lineage,
  incarnation,
  target: {
    id: "preferences",
    revision: revision(),
    fields: Object.fromEntries(fields.map((field) => [field, { revision: revision(), value: defaults[field] }])),
  },
});

function fixture() {
  const state = snapshot();
  const receipts = new Map<string, MobileCommandOutcome>();
  const posts: PreferenceCommand[] = [];
  let online = true;
  let loseReply = false;
  let winningLocale: "it" | undefined;
  let applied = 0;
  const request: AccountRequest = async (path, options) => {
    if (!online) throw new ConnectionError("offline");
    if (path.endsWith("/sessions/current")) return { status: 200, notModified: false, data: { session: { id: state.lineage } } };
    if (path.endsWith("/account/preferences"))
      return { status: 200, notModified: false, data: { ...structuredClone(state.target), incarnation: state.incarnation } };
    expect(path).toBe("/api/mobile/v1/commands");
    expect(options?.method).toBe("POST");
    const { commands, incarnation } = mobileCommandBatchSchema.parse(options?.body);
    expect(incarnation).toBe(state.incarnation);
    const [command] = commands;
    if (command?.type !== "preferences.set") throw new Error("Unexpected command");
    posts.push(command);
    let outcome = receipts.get(command.id);
    if (!outcome) {
      expect(command.payload.locale).toBeDefined();
      if (winningLocale) {
        state.target.fields.locale = { value: winningLocale, revision: revision(2) };
        outcome = { id: command.id, outcome: "conflicted", current: { ...state.target, fields: { locale: state.target.fields.locale } } };
      } else {
        expect(command.base.locale).toBe(state.target.fields.locale?.revision);
        applied++;
        state.target.fields.locale = { value: command.payload.locale!, revision: revision(applied) };
        outcome = { id: command.id, outcome: "applied", target: { ...state.target, fields: { locale: state.target.fields.locale } } };
      }
      receipts.set(command.id, outcome);
    }
    if (loseReply) {
      loseReply = false;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    return { status: 200, notModified: false, data: { incarnation, outcomes: [outcome] } };
  };
  return {
    api: preferenceApi(request),
    posts,
    state,
    applied: () => applied,
    disconnect: () => {
      online = false;
    },
    reconnect: () => {
      online = true;
    },
    dropNextReply: () => {
      loseReply = true;
    },
    forceConflict: () => {
      winningLocale = "it";
    },
  };
}

const sample = new Date(Date.UTC(2027, 0, 23));
const formattedDate = (locale: Locale, order: "dmy" | "mdy") =>
  dateTimeFormat({ timeZone: "UTC", month: "2-digit", day: "2-digit", year: "numeric" }, intlLocale(locale, order)).format(sample);
const id = () => preferenceCommandId(Date.now(), randomBytes(16));

describe("account preferences", () => {
  let directory: string;
  let manager: ReplicaManager;
  let handles: Replica[];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "nibloft-preferences-"));
    manager = new ReplicaManager(nodeSql, nodeFiles(directory));
    handles = [];
  });
  afterEach(async () => {
    await Promise.all(handles.map((replica) => replica.close()));
    await removeTestTempDir(directory);
  });

  async function open(instanceId = "a".repeat(32), accountId = "same-user") {
    const replica = await manager.open({ canonicalOrigin: "https://nibloft.example", instanceId, accountId });
    handles.push(replica);
    return { store: new SqlitePreferences(replica, id), replica };
  }
  async function restart(replica: Replica) {
    await replica.close();
    manager = new ReplicaManager(nodeSql, nodeFiles(directory));
    return (await open()).store;
  }

  it.each([502, 1002])("upgrades from before migration %i without losing hidden shortcuts or a pending New Space receipt", async (firstPending) => {
    const prefix = replicaMigrations.slice(
      0,
      replicaMigrations.findIndex(({ id }) => id === firstPending),
    );
    manager = new ReplicaManager(nodeSql, nodeFiles(directory), prefix);
    const { replica } = await open();
    const observed = snapshot();
    observed.target.fields.sidebarHidden = { revision: revision(), value: ["inbox", "newSpace"] };
    await replica.write((tx) => tx.run({ table: "account_preferences" }, "UPDATE account_preferences SET observed = ?", [JSON.stringify(observed)]));
    const attempt = { key: id(), generation: observed.incarnation, change: { kind: "create", name: "Study", icon: null } } as const;
    await new SpaceAdminStore(replica, () => true).put(attempt);
    await replica.close();

    manager = new ReplicaManager(nodeSql, nodeFiles(directory));
    const upgraded = await open();
    expect(await upgraded.replica.read("SELECT id FROM replica_migrations WHERE id IN (502, 1002) ORDER BY version")).toEqual([{ id: 502 }, { id: 1002 }]);
    expect(await upgraded.replica.read("SELECT * FROM database_row_properties")).toEqual([]);
    const { shortcutOrder, values } = await upgraded.store.snapshot();
    expect(shortcutOrder.slice(0, 3)).toEqual(["home", "tasks", "reminders"]);
    expect(values.sidebarHidden).toEqual(["newSpace"]);
    await upgraded.store.moveShortcut({ id: "tasks", target: "home", before: true, visible: ["home", "tasks"] });
    expect((await upgraded.store.snapshot()).shortcutOrder.slice(0, 3)).toEqual(["tasks", "home", "reminders"]);
    expect(await new SpaceAdminStore(upgraded.replica, () => true).pending(attempt.key)).toEqual(attempt);
  });

  it("switches the shared catalogue and automatic date order as soon as the edit is stored", async () => {
    const { store } = await open();
    await store.observe(snapshot());
    const before = accountFormatting((await store.snapshot()).values);
    await store.enqueue(id(), { field: "locale", value: "fr" });
    const after = accountFormatting((await store.snapshot()).values);
    expect(before.t("account.profile")).toBe("Profile");
    expect(after.t("account.profile")).toBe("Profil");
    expect(before.dateOrder).toBe("mdy");
    expect(after.dateOrder).toBe("dmy");
    expect(formattedDate(before.locale, before.dateOrder)).toBe("01/23/2027");
    expect(formattedDate(after.locale, after.dateOrder)).toBe("23/01/2027");
  });

  it("uses the chosen order ahead of the locale default", async () => {
    const { store } = await open();
    await store.observe(snapshot());
    await store.enqueue(id(), { field: "dateOrder", value: "dmy" });
    const { locale, dateOrder } = accountFormatting((await store.snapshot()).values);
    expect(dateOrder).toBe("dmy");
    expect(formattedDate(locale, dateOrder)).toBe("23/01/2027");
  });

  it("isolates pending and device-only preferences by both instance and account", async () => {
    const { store: a } = await open();
    const { store: b } = await open("b".repeat(32));
    const { store: c } = await open("a".repeat(32), "different-user");
    const server = fixture();
    await a.observe(snapshot());
    await a.enqueue(id(), { field: "locale", value: "es" });
    await a.setTheme("dark");
    await new PreferenceSync(b, server.api).run();
    await new PreferenceSync(c, server.api).run();
    expect((await a.snapshot()).values.locale).toBe("es");
    expect((await b.snapshot()).values.locale).toBe("en");
    expect((await c.snapshot()).values.locale).toBe("en");
    expect((await b.snapshot()).theme).toBe("system");
    expect((await c.snapshot()).theme).toBe("system");
    expect(server.posts).toHaveLength(0);
    expect(await a.pending()).toHaveLength(1);
  });

  it("applies an offline change locally, restores it after restart, and sends one command on reconnect", async () => {
    const server = fixture();
    const { store, replica } = await open();
    await new PreferenceSync(store, server.api).run();
    server.disconnect();
    const commandId = id();
    await store.enqueue(commandId, { field: "locale", value: "de" });
    await expect(new PreferenceSync(store, server.api).run()).rejects.toMatchObject({ code: "offline" });
    const restored = await restart(replica);
    expect((await restored.snapshot()).values.locale).toBe("de");
    expect(await restored.pending()).toMatchObject([{ command: { id: commandId } }]);
    server.reconnect();
    const sync = new PreferenceSync(restored, server.api);
    await Promise.all([sync.run(), sync.run()]);
    expect(server.posts).toMatchObject([{ id: commandId }]);
    expect(await restored.pending()).toHaveLength(0);
    expect((await restored.snapshot()).values.locale).toBe("de");
  });

  it("retries an identical command after a lost reply without applying it twice", async () => {
    const server = fixture();
    const { store, replica } = await open();
    const sync = new PreferenceSync(store, server.api);
    await sync.run();
    await store.enqueue(id(), { field: "locale", value: "fr" });
    server.dropNextReply();
    await expect(sync.run()).rejects.toMatchObject({ code: "timeout" });
    const restored = await restart(replica);
    await new PreferenceSync(restored, server.api).run();
    expect(server.posts).toHaveLength(2);
    expect(server.posts[0]).toEqual(server.posts[1]);
    expect(server.applied()).toBe(1);
    expect(await restored.pending()).toHaveLength(0);
  });

  it("surfaces the winning server receipt even if the follow-up read fails", async () => {
    const server = fixture();
    const { store } = await open();
    const api = { ...server.api, read: vi.fn(server.api.read) };
    const sync = new PreferenceSync(store, api);
    await sync.run();
    await store.enqueue(id(), { field: "locale", value: "de" });
    api.read.mockResolvedValueOnce(snapshot()).mockRejectedValueOnce(new ConnectionError("offline"));
    server.forceConflict();
    await expect(sync.run()).rejects.toMatchObject({ code: "offline" });
    expect(await store.snapshot()).toMatchObject({ notices: { locale: "conflict" }, pending: 0, values: { locale: "it" } });
  });

  it("keeps theme and reader settings across a restart", async () => {
    const { store, replica } = await open();
    await store.setTheme("dark");
    await store.setReader({ defaultZoom: "fit-page", colorLabels: { yellow: "Exam" } });
    const restored = await restart(replica);
    expect(await restored.snapshot()).toMatchObject({ theme: "dark", reader: { defaultZoom: "fit-page", colorLabels: { yellow: "Exam" } } });
    expect(await restored.pending()).toHaveLength(0);
  });

  it("preserves both rapid changes to the sidebar's shared field", async () => {
    const { store } = await open();
    await store.observe(snapshot());
    await Promise.all([store.setSidebar(id(), "graph", false), store.setSidebar(id(), "shared", false)]);
    expect((await store.snapshot()).values.sidebarHidden).toEqual(["graph", "shared"]);
    expect((await store.pending())[1]?.command.payload.sidebarHidden).toEqual(["graph", "shared"]);
  });

  it("applies only the offline taps when the first signed list arrives after restart", async () => {
    const { store, replica } = await open();
    await store.setSidebar(id(), "library", false);
    await store.setSidebar(id(), "search", false);
    await store.setSidebar(id(), "library", true);
    const restored = await restart(replica);
    const server = snapshot();
    server.target.fields.sidebarHidden = { value: ["graph", "plugin:timer", "library"], revision: revision() };
    await restored.observe(server);
    expect((await restored.snapshot()).values.sidebarHidden).toEqual(["graph", "plugin:timer", "search"]);
    expect((await restored.pending()).map(({ command }) => command.payload.sidebarHidden)).toEqual([
      ["graph", "plugin:timer", "library"],
      ["graph", "plugin:timer", "library", "search"],
      ["graph", "plugin:timer", "search"],
    ]);
  });

  it("recovers single-item changes in older dependent lists and keeps them through repeated conflicts", async () => {
    const { store, replica } = await open();
    await store.observe(snapshot());
    // Older versions journaled the complete list without the tapped item's name.
    for (const value of [["library"], ["library", "search"], ["search"]]) {
      await store.enqueue(id(), { field: "sidebarHidden", value });
    }
    const restored = await restart(replica);
    async function conflict(clock: number, value: string[]) {
      const [head] = await restored.readyBatch();
      const current = snapshot().target;
      current.fields = { sidebarHidden: { revision: revision(clock), value } };
      await restored.acknowledge(head!, { id: head!.id, outcome: "conflicted", current });
    }
    await conflict(1, ["trash"]);
    expect((await restored.pending()).map(({ command }) => command.payload.sidebarHidden)).toEqual([
      ["trash", "search"],
      ["trash", "search"],
    ]);
    await conflict(2, ["graph", "trash", "library"]);
    expect((await restored.snapshot()).values.sidebarHidden).toEqual(["graph", "trash"]);
    expect((await restored.readyBatch())[0]?.command.payload.sidebarHidden).toEqual(["graph", "trash"]);
  });

  it.each(["incarnation", "lineage"] as const)("rebuilds intent with a new command after the %s changes", async (field) => {
    const { store } = await open();
    const server = fixture();
    const sync = new PreferenceSync(store, server.api);
    await sync.run();
    const original = id();
    await store.enqueue(original, { field: "locale", value: "fr" });
    server.state[field] = field === "lineage" ? "device-2" : "b".repeat(32);
    await sync.run();
    expect(await store.snapshot()).toMatchObject({ reset: true, pending: 0, values: { locale: "fr" } });
    expect(server.posts).toHaveLength(1);
    expect(server.posts[0]?.id).not.toBe(original);
  });

  // A server from before reader settings joined the preferences command.
  const withoutReader = () => {
    const observed = snapshot();
    for (const field of Object.keys(observed.target.fields)) if (field.startsWith("reader.")) delete observed.target.fields[field];
    return observed;
  };

  it("keeps reader settings on this iPad while the server cannot keep them", async () => {
    const { store } = await open();
    await store.observe(withoutReader());
    await store.setReader({ defaultZoom: 1.25, colorLabels: { purple: "Theorem" } });
    await store.adoptDeviceReader();
    expect(await store.snapshot()).toMatchObject({ readerSynced: false, reader: { defaultZoom: 1.25, colorLabels: { purple: "Theorem" } }, pending: 0 });
  });

  it("queues reader settings as preference edits once the server keeps them, and shows the queued value at once", async () => {
    const { store } = await open();
    const observed = snapshot();
    observed.target.fields["reader.quoteTarget"] = { revision: revision(3), value: "ask" };
    await store.observe(observed);
    for (const edit of readerEdits({ defaultZoom: "fit-page", colorLabels: { purple: "Theorem" } })) await store.enqueue(id(), edit);
    const view = await store.snapshot();
    expect(view).toMatchObject({ readerSynced: true, pending: 2 });
    expect(view.reader).toEqual({ quoteTarget: "ask", defaultZoom: "fit-page", colorLabels: { purple: "Theorem" } });
    const queued = await store.pending();
    expect(queued.map(({ field, command }) => [field, command.payload.reader, command.base])).toEqual([
      ["reader.defaultZoom", { defaultZoom: "fit-page" }, { "reader.defaultZoom": revision() }],
      ["reader.colorLabels.purple", { colorLabels: { purple: "Theorem" } }, { "reader.colorLabels.purple": revision() }],
    ]);
  });

  it("carries reader settings kept on this iPad over to the account once, without replacing what the account chose", async () => {
    const { store, replica } = await open();
    await store.observe(withoutReader());
    await store.setReader({ defaultZoom: 1.25, quoteTarget: "ask", dimPagesInDarkMode: false, colorLabels: { purple: "Theorem", green: "Example" } });
    const observed = snapshot();
    observed.target.fields["reader.quoteTarget"] = { revision: revision(3), value: "side-pane" };
    await store.observe(observed);
    await store.enqueue(id(), { field: "reader.dimPagesInDarkMode", value: true });

    await store.adoptDeviceReader();
    const queued = await store.pending();
    expect(queued.map(({ field }) => field)).toEqual([
      "reader.dimPagesInDarkMode",
      "reader.defaultZoom",
      "reader.colorLabels.purple",
      "reader.colorLabels.green",
    ]);
    expect(queued.find(({ field }) => field === "reader.dimPagesInDarkMode")?.command.payload.reader).toEqual({ dimPagesInDarkMode: true });
    // Carried values apply only on their exact base; the edit made here keeps the ordinary rule.
    expect(queued.map(({ command }) => command.payload.exactBases ?? false)).toEqual([false, true, true, true]);
    expect((await store.snapshot()).reader).toEqual({
      defaultZoom: 1.25,
      quoteTarget: "side-pane",
      dimPagesInDarkMode: true,
      colorLabels: { purple: "Theorem", green: "Example" },
    });
    expect(await replica.read("SELECT reader FROM account_preferences")).toEqual([{ reader: "{}" }]);
    await store.adoptDeviceReader();
    expect(await store.pending()).toHaveLength(4);
  });

  it("sends a carried-over reader setting with the same receipt and conflict handling as other preferences", async () => {
    const { store } = await open();
    const server = fixture();
    await store.observe(withoutReader());
    await store.setReader({ defaultZoom: 1.25 });
    const reader = new Map<string, unknown>();
    const request: AccountRequest = async (path, options) => {
      if (path.endsWith("/sessions/current")) return { status: 200, notModified: false, data: { session: { id: server.state.lineage } } };
      if (path.endsWith("/account/preferences"))
        return { status: 200, notModified: false, data: { ...structuredClone(server.state.target), incarnation: server.state.incarnation } };
      const { commands, incarnation } = mobileCommandBatchSchema.parse(options?.body);
      const outcomes = commands.map((command) => {
        if (command.type !== "preferences.set") throw new Error("Unexpected command");
        expect(command.base["reader.defaultZoom"]).toBe(server.state.target.fields["reader.defaultZoom"]?.revision);
        reader.set("defaultZoom", command.payload.reader?.defaultZoom);
        server.state.target.fields["reader.defaultZoom"] = { value: command.payload.reader!.defaultZoom!, revision: revision(4) };
        return {
          id: command.id,
          outcome: "applied",
          target: { ...server.state.target, fields: { "reader.defaultZoom": server.state.target.fields["reader.defaultZoom"] } },
        };
      });
      return { status: 200, notModified: false, data: { incarnation, outcomes } };
    };
    await new PreferenceSync(store, preferenceApi(request)).run();
    expect(reader.get("defaultZoom")).toBe(1.25);
    expect(await store.snapshot()).toMatchObject({ readerSynced: true, pending: 0, reader: { defaultZoom: 1.25 } });
  });

  it("reads reader settings the server never stored as null and a value this version cannot show as unknown", () => {
    expect(readServerField("reader.defaultZoom", null)).toBeNull();
    expect(readServerField("reader.defaultZoom", 1.5)).toBe(1.5);
    expect(readServerField("reader.defaultZoom", 50)).toBeUndefined();
    expect(readServerField("reader.colorLabels.purple", "Theorem")).toBe("Theorem");
    expect(readServerField("reader.colorLabels.purple", "x".repeat(61))).toBeUndefined();
    expect(readServerField("reader.quoteTarget", "elsewhere")).toBeUndefined();
  });

  it("carries the valid local reader settings even when another kept value is one this version cannot use", async () => {
    const { store, replica } = await open();
    await store.observe(snapshot());
    const local = { defaultZoom: 50, quoteTarget: "ask", colorLabels: { purple: "Theorem", brown: "x", red: 5 } };
    await replica.write((tx) => tx.run({ table: "account_preferences" }, "UPDATE account_preferences SET reader = ?", [JSON.stringify(local)]));
    await store.adoptDeviceReader();
    expect((await store.pending()).map(({ field }) => field)).toEqual(["reader.quoteTarget", "reader.colorLabels.purple"]);
  });

  it("lets a carried-over setting that conflicts give way to the account's value without a notice", async () => {
    const { store } = await open();
    await store.observe(withoutReader());
    await store.setReader({ defaultZoom: 1.25 });
    const observed = snapshot();
    await store.observe(observed);
    await store.adoptDeviceReader();
    const [item] = await store.pending();
    const current = { ...observed.target, fields: { "reader.defaultZoom": { value: 1.5, revision: revision(9) } } };
    await store.acknowledge(item!, { id: item!.command.id, outcome: "conflicted", current });
    expect(await store.snapshot()).toMatchObject({ pending: 0, notices: {}, reader: { defaultZoom: 1.5 } });
  });

  it("keeps the conflict notice for an ordinary edit stored before carried edits existed", async () => {
    const { store, replica } = await open();
    const observed = snapshot();
    await store.observe(observed);
    // The command as an earlier version stored it: no exactBases member.
    const command = {
      id: id(),
      type: "preferences.set",
      dependsOn: [],
      payload: { id: "preferences", reader: { defaultColor: "blue" } },
      base: { "reader.defaultColor": revision() },
    };
    await replica.write((tx) =>
      tx.run({ table: "preference_commands" }, "INSERT INTO preference_commands(id, field, lineage, incarnation, command) VALUES (?, ?, ?, ?, ?)", [
        command.id,
        "reader.defaultColor",
        observed.lineage,
        observed.incarnation,
        JSON.stringify(command),
      ]),
    );
    const [item] = await store.readyBatch();
    expect(item!.command).toEqual(command);
    const current = { ...observed.target, fields: { "reader.defaultColor": { value: "red", revision: revision(9) } } };
    await store.acknowledge(item!, { id: command.id, outcome: "conflicted", current });
    expect(await store.snapshot()).toMatchObject({ pending: 0, notices: { "reader.defaultColor": "conflict" }, reader: { defaultColor: "red" } });
  });

  it("drops a carried-over setting when a new device session finds the account chose one, and rebases it otherwise", async () => {
    const { store } = await open();
    await store.observe(withoutReader());
    await store.setReader({ defaultZoom: 1.25, quoteTarget: "ask" });
    await store.observe(snapshot());
    await store.adoptDeviceReader();
    expect((await store.pending()).map(({ field }) => field)).toEqual(["reader.defaultZoom", "reader.quoteTarget"]);
    const next = snapshot("device-2");
    next.target.fields["reader.quoteTarget"] = { revision: revision(5), value: "side-pane" };
    await store.observe(next);
    const queued = await store.pending();
    expect(queued.map(({ field, lineage, command }) => [field, lineage, command.payload.exactBases])).toEqual([["reader.defaultZoom", "device-2", true]]);
    expect((await store.snapshot()).reader).toEqual({ defaultZoom: 1.25, quoteTarget: "side-pane" });
  });
});
