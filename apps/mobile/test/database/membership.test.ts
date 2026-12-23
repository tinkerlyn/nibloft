import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { orderingNotice } from "../../src/database/cells/core/value";
import { calendarDayKey } from "../../src/database/model/calendar";
import { readMemberships } from "../../src/database/model/membershipStore";
import { clearDatabaseProjections, clearSelection, revokeDatabaseGrants } from "../../src/database/model/purge";
import { selectionKey } from "../../src/database/model/selection";
import type { DatabaseSelection, DatabaseTransport } from "../../src/database/model/types";
import {
  mobileDatabaseFrameKey,
  mobileDatabaseMembershipTag,
  mobileViewMembershipBasis,
  type DatabaseViewInfo,
  type MobileDatabaseFrame,
  type MobileDatabaseMembership,
} from "../../src/reuse/database";
import { purgeReplicaDerivedData } from "../../src/storage";
import { amount, device, fakeProjection, follow, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Saved views this iPad cannot order (archive issue 246) show the server's list for this account as of the last sync,
 * also offline; without one they say they are not exact.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function open(...args: Parameters<typeof device>) {
  const replica = await device(...args);
  cleanups.push(replica.close);
  return replica;
}

const plugin = property("plugin", "formula", "Tripled", { expression: 'serverOnly(prop("Amount"))' });
const nested = property("nested", "formula", "Clients reached", { expression: 'length(prop("Project").prop("Client").flat())' });
const stage = property("stage", "select", "Stage", { options: [{ id: "todo", name: "To do", color: "gray" }, { id: "done", name: "Done", color: "green" }] });
const due = property("due", "date", "Due");
const title = property("title", "title", "Name");
const number = (value: number) => ({ kind: "number" as const, value });
const pluginFilter = { filters: [{ propertyId: "plugin", operator: "gt" as const, value: 6 }], sorts: [{ propertyId: "plugin", direction: "desc" as const }] };
const view = (id: string, type: DatabaseViewInfo["type"], config: DatabaseViewInfo["config"], position = 0): MobileDatabaseFrame => ({
  type: "view",
  view: { id, name: id, type, config, position },
});

/** Alpha 1, Bravo 5, Charlie 9 (manual order), with the server's tripled values flagged as a plugin function. */
function frames(views: MobileDatabaseFrame[] = [view("plugin", "table", pluginFilter)]): MobileDatabaseFrame[] {
  const rows = [
    ["alpha", 1, "todo", "2026-03-27"],
    ["bravo", 5, "done", "2026-03-28"],
    ["charlie", 9, "todo", "2026-03-29"],
  ] as const;
  return [
    { type: "schema", databaseId: "source", role: "full", properties: [title, amount, plugin, nested, stage, due] },
    ...views,
    ...rows.map(([id, value, state, day], i) => {
      const frame = row(id, i ? rows[i - 1]![0] : null, { title: id, amount: value, stage: state, due: day }, {
        plugin: { value: number(value * 3), partial: "plugin-function" },
        nested: { value: number(i), partial: "unavailable" },
      });
      return { ...frame, row: { ...frame.row, title: id } };
    }),
  ];
}

type Lists = Record<string, string[] | "too_large" | "unknown">;
/** The server's membership route: the lists it gives this account, the requests it saw. */
function withMembership(transport: DatabaseTransport, source: () => MobileDatabaseFrame[], lists: Lists, options: { supported?: boolean } = {}) {
  const requests: { views: readonly string[]; etag?: string; selection: Pick<DatabaseSelection, "databaseId" | "owner"> }[] = [];
  const control: { fault?: (views: readonly string[]) => Promise<void> | void; basis?: (viewId: string) => string } = {};
  const sign = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);
  transport.supportsMembership = () => options.supported !== false;
  transport.membership = async (selected, views, _session, etag) => {
    requests.push({ views, etag, selection: selected });
    await control.fault?.(views);
    const saved = new Map(source().flatMap((frame) => (frame.type === "view" ? [[frame.view.id, frame.view] as const] : [])));
    const answer: MobileDatabaseMembership = {
      evaluatedAt: 1,
      views: views.map((id) => {
        const list = lists[id];
        const current = saved.get(id);
        if (!current || !list || list === "unknown") return { id, revision: sign(["unknown", id]), state: "unknown" as const };
        const basis = control.basis?.(id) ?? mobileViewMembershipBasis(current.config);
        if (list === "too_large") return { id, revision: sign(["too_large", id, basis]), state: "too_large" as const, basis };
        return { id, revision: sign(["listed", id, basis, list]), state: "listed" as const, basis, rows: list };
      }),
    };
    if (etag === mobileDatabaseMembershipTag(answer.views.map(({ revision }) => revision))) return { notModified: true };
    return answer;
  };
  return { requests, control };
}

async function world(views?: MobileDatabaseFrame[], lists: Lists = { plugin: ["charlie", "bravo"] }, options?: { supported?: boolean }) {
  let current = frames(views);
  const server = fakeProjection(current);
  const membership = withMembership(server.transport, () => current, lists, options);
  const opened = await open(server.transport);
  return {
    ...opened,
    server,
    ...membership,
    lists,
    replace(next: MobileDatabaseFrame[]) {
      current = next;
    },
  };
}

const ids = async (handle: ReturnType<Awaited<ReturnType<typeof open>>["model"]["openView"]>, group?: string) =>
  (await handle.read(0, 100, group))?.rows.map(({ row }) => row.id);
const kept = (w: Awaited<ReturnType<typeof world>>, key = selectionKey(selection)) =>
  w.replica.readSnapshot((tx) => readMemberships(tx, key)).then((lists) => lists.map(({ viewId }) => viewId));

describe("a view this iPad cannot order shows the server's list", () => {
  it("for a filter and sort on a plugin formula, in table, list, board, calendar and timeline, also offline", async () => {
    const types = ["table", "list", "board", "calendar", "timeline"] as const;
    const w = await world(
      types.map((type, i) => view(type, type, { ...pluginFilter, ...(type === "board" ? { groupBy: "stage" } : {}) }, i)),
      Object.fromEntries(types.map((type) => [type, ["charlie", "bravo"]])),
    );
    expect(await follow(w.model)).toBe("current");
    expect(w.requests.map(({ views }) => views)).toEqual([[...types]]);
    for (const type of types) {
      const handle = w.model.openView(selection, { viewId: type });
      const window = await handle.read(0, 100);
      expect(window?.info.ordering, type).toBe("server");
      expect(orderingNotice(window!.info), type).toBe("mobileDatabase.viewFromServer");
      expect(window?.rows.map(({ row }) => row.id), type).toEqual(["charlie", "bravo"]);
      if (type === "board") {
        expect(window?.info.groups.map(({ key, count }) => [key, count])).toEqual([
          ["todo", 1],
          ["done", 1],
          ["", 0],
        ]);
        expect(await ids(handle, "todo")).toEqual(["charlie"]);
      }
      if (type === "calendar") expect(window?.info.cells).toEqual({ [calendarDayKey("2026-03-28")]: 1, [calendarDayKey("2026-03-29")]: 1 });
      handle.close();
    }
    // Offline: the kept list is read from the replica, with no request.
    w.control.fault = () => {
      throw new ConnectionError("offline");
    };
    const handle = w.model.openView(selection, { viewId: "table" });
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    handle.close();
  });

  it("for a filter or sort on a related row's relation that the projection does not carry", async () => {
    const w = await world(
      [view("nested", "table", { filters: [{ propertyId: "nested", operator: "gte", value: 1 }] }), view("by-nested", "list", { sorts: [{ propertyId: "nested", direction: "desc" }] }, 1)],
      { nested: ["bravo", "charlie"], "by-nested": ["charlie", "bravo", "alpha"] },
    );
    await follow(w.model);
    expect(w.requests.map(({ views }) => views)).toEqual([["nested", "by-nested"]]);
    const filtered = w.model.openView(selection, { viewId: "nested" });
    expect(await ids(filtered)).toEqual(["bravo", "charlie"]);
    const sorted = w.model.openView(selection, { viewId: "by-nested" });
    expect(await ids(sorted)).toEqual(["charlie", "bravo", "alpha"]);
    filtered.close();
    sorted.close();
  });

  it("asks nothing for a view this iPad can order itself, which behaves as before", async () => {
    const w = await world([view("plain", "table", { filters: [{ propertyId: "amount", operator: "gt", value: 2 }], sorts: [{ propertyId: "amount", direction: "desc" }] })], {});
    await follow(w.model);
    expect(w.requests).toEqual([]);
    const handle = w.model.openView(selection, { viewId: "plain" });
    const window = await handle.read();
    expect(window?.info.ordering).toBe("local");
    expect(orderingNotice(window!.info)).toBeUndefined();
    expect(window?.rows.map(({ row }) => row.id)).toEqual(["charlie", "bravo"]);
    expect(await kept(w)).toEqual([]);
    handle.close();
  });

  it("says the view is not exact against an older server, and when the view has more rows than a list may hold", async () => {
    const older = await world(undefined, { plugin: ["charlie", "bravo"] }, { supported: false });
    await follow(older.model);
    expect(older.requests).toEqual([]);
    const handle = older.model.openView(selection);
    const window = await handle.read();
    expect(window?.info).toMatchObject({ ordering: "disabled" });
    expect(window?.info.orderingLimit).toBeUndefined();
    expect(orderingNotice(window!.info)).toBe("mobileDatabase.viewNotExact");
    expect(window?.rows.map(({ row }) => row.id)).toEqual(["alpha", "bravo", "charlie"]);
    handle.close();

    const large = await world(undefined, { plugin: "too_large" });
    await follow(large.model);
    const limited = large.model.openView(selection);
    const info = (await limited.read())!.info;
    expect(info).toMatchObject({ ordering: "disabled", orderingLimit: "too_large" });
    expect(orderingNotice(info)).toBe("mobileDatabase.viewTooLarge");
    limited.close();
  });

  it("forgets its lists once the server stops offering them, and says the view is not exact", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection);
    expect((await handle.read())?.info.ordering).toBe("server");
    w.server.transport.supportsMembership = () => false;
    await w.model.refresh(selection);
    expect(await kept(w)).toEqual([]);
    const info = (await handle.read())?.info;
    expect(info?.ordering).toBe("disabled");
    expect(orderingNotice(info!)).toBe("mobileDatabase.viewNotExact");
    handle.close();
  });

  it("ignores a list computed from other filters or sorts than the view now has", async () => {
    const w = await world();
    w.control.basis = () => mobileViewMembershipBasis({ filters: [{ propertyId: "plugin", operator: "gt", value: 0 }] });
    await follow(w.model);
    const handle = w.model.openView(selection);
    expect((await handle.read())?.info.ordering).toBe("disabled");
    handle.close();
  });

  it("shows no row the replica does not hold, even when a kept list names one", async () => {
    const w = await world();
    await follow(w.model);
    const key = selectionKey(selection);
    // A list naming a row this replica never received, written past the prune that normally keeps lists to held rows.
    await w.replica.write((tx) =>
      tx.run({ table: "database_view_members", key }, "UPDATE database_view_members SET row_ids = ? WHERE selection = ?", [JSON.stringify(["ghost", "charlie", "bravo"]), key]),
    );
    const handle = w.model.openView(selection);
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    expect((await handle.read())?.info.ordering).toBe("server");
    handle.close();
  });

  it("reads again when the projection changes, with the kept revisions: unchanged costs a 304", async () => {
    const w = await world();
    await follow(w.model);
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]!.etag).toBeUndefined();
    // An unchanged projection asks nothing.
    await w.model.refresh(selection);
    expect(w.requests).toHaveLength(1);
    const handle = w.model.openView(selection);
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    const changes: unknown[] = [];
    handle.subscribe((change) => changes.push(change));
    // A browser edit elsewhere in the row moves the watermark: the device asks conditionally and gets a 304.
    const bravo = w.server;
    bravo.nextFrames([{ ...(frames()[3] as Extract<MobileDatabaseFrame, { type: "row" }>), row: { ...(frames()[3] as Extract<MobileDatabaseFrame, { type: "row" }>).row, icon: "⭐" } }]);
    await w.model.refresh(selection);
    expect(w.requests).toHaveLength(2);
    expect(w.requests[1]!.etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    // A changed list replaces the kept one and tells the open view.
    w.lists.plugin = ["bravo", "charlie"];
    w.server.nextFrames([frames()[3]!]);
    await w.model.refresh(selection);
    expect(w.requests).toHaveLength(3);
    expect(changes).toContainEqual({ rows: null, layout: true });
    expect(await ids(handle)).toEqual(["bravo", "charlie"]);
    handle.close();
  });

  it("asks for at most eight views at a time", async () => {
    const many = Array.from({ length: 9 }, (_, i) => view(`v${i}`, "table", pluginFilter, i));
    const w = await world(many, Object.fromEntries(many.map((_, i) => [`v${i}`, ["charlie"]])));
    await follow(w.model);
    expect(w.requests.map(({ views }) => views.length)).toEqual([8, 1]);
    expect(await kept(w)).toHaveLength(9);
  });

  it("asks for a placement's own views with its selector", async () => {
    const owner = { pageId: "host", blockId: "block" };
    const placement = { databaseId: "source", owner };
    const base = frames();
    const placed: MobileDatabaseFrame[] = [
      { ...(base[0] as Extract<MobileDatabaseFrame, { type: "schema" }>), linked: { ...owner, canEditViews: false, inherited: false } },
      ...base.slice(1),
    ];
    const server = fakeProjection(placed);
    const membership = withMembership(server.transport, () => placed, { plugin: ["bravo"] });
    const w = await open(server.transport, undefined, { catalog: [] });
    expect(await follow(w.model, placement)).toBe("current");
    expect(membership.requests[0]?.selection).toEqual({ databaseId: "source", owner });
    const handle = w.model.openView(placement);
    expect(await ids(handle)).toEqual(["bravo"]);
    handle.close();
  });
});

describe("edits made on this iPad since the list was read", () => {
  it("show a new local row after the list, hide a row the projection lost, and move nothing else", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection);
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    const delta = "0f0e0d0c-0b0a-4908-8706-050403020100";
    await w.model.createRow(selection, { id: delta, title: "delta", values: { amount: 0 } });
    expect(await ids(handle)).toEqual(["charlie", "bravo", delta]);
    // A local edit that would take Bravo out of the filter stays as listed until the next list.
    await w.model.setCells(selection, "bravo", { amount: 0 });
    expect(await ids(handle)).toEqual(["charlie", "bravo", delta]);
    // Charlie is trashed in the browser: the delta removes it, and the kept list forgets it, even when the list read fails.
    w.control.fault = () => {
      throw new ConnectionError("server_error", { status: 503 });
    };
    w.server.next([{ op: "remove", key: mobileDatabaseFrameKey(frames()[4]!) }]);
    await w.model.refresh(selection);
    expect(await ids(handle)).toEqual(["bravo", delta]);
    const [list] = await w.replica.readSnapshot((tx) => readMemberships(tx, selectionKey(selection)));
    expect(list).toMatchObject({ state: "listed", rows: ["bravo"] });
    handle.close();
  });
});

describe("a sync while the next list read fails", () => {
  const failing = (w: Awaited<ReturnType<typeof world>>, status = 503) => {
    w.control.fault = () => {
      throw new ConnectionError(status === 429 ? "throttled" : "server_error", { status });
    };
  };
  const accepted = (id: string, after: string, value: number) => {
    const frame = row(id, after, { title: id, amount: value }, { plugin: { value: number(value * 3), partial: "plugin-function" }, nested: { value: number(0), partial: "unavailable" } });
    return { ...frame, row: { ...frame.row, title: id } };
  };

  it("keeps showing a row created on this iPad once the projection carries it", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection);
    const delta = "0f0e0d0c-0b0a-4908-8706-050403020100";
    await w.model.createRow(selection, { id: delta, title: "delta", values: { amount: 3 } });
    expect(await ids(handle)).toEqual(["charlie", "bravo", delta]);
    failing(w);
    w.server.nextFrames([accepted(delta, "charlie", 3)]);
    await w.model.refresh(selection);
    expect(await ids(handle)).toEqual(["charlie", "bravo", delta]);
    expect((await handle.read())?.info.ordering).toBe("server");
    // Offline after a relaunch, the kept list still shows it.
    const [list] = await w.replica.readSnapshot((tx) => readMemberships(tx, selectionKey(selection)));
    expect(list).toMatchObject({ state: "listed", rows: ["charlie", "bravo", delta] });
    // The next list says where it belongs.
    w.control.fault = undefined;
    w.lists.plugin = ["charlie", "bravo"];
    w.server.nextFrames([{ ...(frames()[3] as Extract<MobileDatabaseFrame, { type: "row" }>), row: { ...(frames()[3] as Extract<MobileDatabaseFrame, { type: "row" }>).row, icon: "⭐" } }]);
    await w.model.refresh(selection);
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    handle.close();
  });

  it("shows a row created elsewhere after the listed rows, and keeps hiding a row the list left out", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection);
    failing(w);
    const echo = "1f0e0d0c-0b0a-4908-8706-050403020100";
    // Alpha (left out by the list) is edited elsewhere, and Echo is new.
    const alpha = frames()[2] as Extract<MobileDatabaseFrame, { type: "row" }>;
    w.server.nextFrames([{ ...alpha, row: { ...alpha.row, icon: "⭐" } }, accepted(echo, "charlie", 4)]);
    await w.model.refresh(selection);
    expect(await ids(handle)).toEqual(["charlie", "bravo", echo]);
    // A row the projection lost stays hidden.
    const moved = accepted(echo, "bravo", 4);
    w.server.next([
      { op: "remove", key: mobileDatabaseFrameKey(frames()[4]!) },
      { op: "upsert", key: mobileDatabaseFrameKey(moved), frame: moved },
    ]);
    await w.model.refresh(selection);
    expect(await ids(handle)).toEqual(["bravo", echo]);
    handle.close();
  });

  it("keeps the old list and its note after a 429", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection);
    failing(w, 429);
    const bravo = frames()[3] as Extract<MobileDatabaseFrame, { type: "row" }>;
    w.server.nextFrames([{ ...bravo, row: { ...bravo.row, icon: "⭐" } }]);
    await w.model.refresh(selection);
    const info = (await handle.read())?.info;
    expect(info?.ordering).toBe("server");
    expect(orderingNotice(info!)).toBe("mobileDatabase.viewFromServer");
    expect(await ids(handle)).toEqual(["charlie", "bravo"]);
    handle.close();
  });

  it("asks once per refresh that changed the projection", async () => {
    const w = await world();
    await follow(w.model);
    const bravo = frames()[3] as Extract<MobileDatabaseFrame, { type: "row" }>;
    for (let i = 0; i < 10; i++) {
      w.server.nextFrames([{ ...bravo, row: { ...bravo.row, icon: String(i) } }]);
      await w.model.refresh(selection);
    }
    expect(w.requests).toHaveLength(11);
  });
});

describe("kept lists go wherever the projection goes", () => {
  it("on unfollow, a denied selection, a grant reset, account recovery and sign-out", async () => {
    const w = await world();
    const key = selectionKey(selection);
    await follow(w.model);
    expect(await kept(w)).toEqual(["plugin"]);
    await w.replica.write((tx) => clearSelection(tx, key));
    expect(await kept(w)).toEqual([]);

    await w.model.refresh(selection);
    expect(await kept(w)).toEqual(["plugin"]);
    await w.replica.write((tx) => clearDatabaseProjections(tx));
    expect(await kept(w)).toEqual([]);

    await w.model.refresh(selection);
    await w.replica.write((tx) => revokeDatabaseGrants(tx));
    expect(await kept(w)).toEqual([]);

    await w.model.refresh(selection);
    expect(await kept(w)).toEqual(["plugin"]);
    await w.replica.write((tx) => purgeReplicaDerivedData(tx));
    expect(await w.replica.read("SELECT * FROM database_view_members")).toEqual([]);
  });

  it("on unfollow", async () => {
    const w = await world();
    await follow(w.model);
    expect(await kept(w)).toEqual(["plugin"]);
    await w.model.unfollow(selection);
    expect(await w.replica.read("SELECT * FROM database_view_members")).toEqual([]);
  });

  it("when the server refuses the list, and the open view stops using it at once", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection);
    expect((await handle.read())?.info.ordering).toBe("server");
    w.control.fault = () => {
      throw new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
    };
    w.server.nextFrames([frames()[3]!]);
    await w.model.refresh(selection);
    expect(await kept(w)).toEqual([]);
    expect((await handle.read())?.info.ordering).toBe("disabled");
    handle.close();
  });

  it("keeps nothing from a reply that arrives after access ended during the sync", async () => {
    const w = await world();
    const key = selectionKey(selection);
    w.control.fault = async () => {
      // Access to the database ends while the membership read is in flight.
      await w.replica.write((tx) => clearSelection(tx, key));
    };
    await follow(w.model);
    expect(w.requests).toHaveLength(1);
    expect(await kept(w)).toEqual([]);
  });

  it("on sign-out, with the replica", async () => {
    const w = await world();
    await follow(w.model);
    expect(await kept(w)).toEqual(["plugin"]);
    await w.replica.close();
    const { testIdentity } = await import("../storage/storage.corpus");
    await w.manager.delete(testIdentity);
    const fresh = await w.manager.open(testIdentity);
    cleanups.push(() => fresh.close());
    expect(await fresh.read("SELECT * FROM database_view_members")).toEqual([]);
  });
});
