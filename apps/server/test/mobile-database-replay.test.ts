import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MOBILE_CLIENT_ID, mobileDatabaseFrameKey, mobileDatabaseRows, type MobileDatabaseFrame, type MobileDatabasePage } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { databaseProperties, databaseViews, pages, workspaceMembers, workspaces } from "../src/db/schema.js";
import { projectDatabase, selectionAccess } from "../src/mobile/database/projection.js";
import { computingOutside } from "../src/formula-turns.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { newToken } from "../src/auth/tokens.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { deviceDatabase } from "./mobile-database-fixture.js";

const instant = new Date("2026-03-08T06:30:01Z");
let app: FastifyInstance;
const extra: FastifyInstance[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(instant);
  app = await makeApp();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const other of extra.splice(0)) await other.close();
  await app.close();
  app.db.$client.close();
});

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function fixture(rowsA: number, rowsB: number) {
  const owner = await setupAdmin(app);
  const ownerId = await owner.id();
  expect((await owner.patch("/api/auth/me", { locale: "en" })).statusCode).toBe(200);
  app.db.transaction((db) => {
    db.insert(workspaces).values({ id: "s", kind: "shared", name: "Database replay" }).run();
    db.insert(workspaceMembers).values({ workspaceId: "s", userId: ownerId, role: "owner" }).run();
    for (const id of ["A", "B", "O"]) {
      db.insert(pages).values({ id, workspaceId: "s", kind: "database", title: id, createdAt: instant, updatedAt: instant }).run();
      db.insert(databaseViews)
        .values({ id: `${id}-v`, databaseId: id, name: "Main", type: "table", config: {}, position: 0 })
        .run();
    }
    db.insert(databaseProperties)
      .values([
        { id: "a-t", databaseId: "A", name: "Name", type: "title", config: {}, position: 0 },
        { id: "a-n", databaseId: "A", name: "N", type: "number", config: {}, position: 1 },
        { id: "a-r", databaseId: "A", name: "Links", type: "relation", config: { databaseId: "B" }, position: 2 },
        {
          id: "a-sum",
          databaseId: "A",
          name: "Sum",
          type: "rollup",
          config: { relationPropertyId: "a-r", targetPropertyId: "b-n", rollupFunction: "sum" },
          position: 3,
        },
        { id: "a-f", databaseId: "A", name: "F", type: "formula", config: { expression: 'prop("N") * 2' }, position: 4 },
        { id: "a-l", databaseId: "A", name: "L", type: "formula", config: { expression: 'map(prop("Links"), current.prop("D"))' }, position: 5 },
        { id: "b-t", databaseId: "B", name: "Name", type: "title", config: {}, position: 0 },
        { id: "b-n", databaseId: "B", name: "N", type: "number", config: {}, position: 1 },
        { id: "b-d", databaseId: "B", name: "D", type: "formula", config: { expression: 'prop("N") * 3' }, position: 2 },
        { id: "o-t", databaseId: "O", name: "Name", type: "title", config: {}, position: 0 },
      ])
      .run();
    for (let i = 0; i < rowsB; i++)
      db.insert(pages)
        .values({
          id: `b${i}`,
          parentId: "B",
          workspaceId: "s",
          kind: "row",
          title: `B ${i}`,
          props: { "b-n": i },
          position: i,
          createdAt: instant,
          updatedAt: instant,
        })
        .run();
    for (let i = 0; i < rowsA; i++)
      db.insert(pages)
        .values({
          id: `a${i}`,
          parentId: "A",
          workspaceId: "s",
          kind: "row",
          title: `A ${i}`,
          props: { "a-n": i, "a-r": [`b${i % rowsB}`, `b${(i * 7) % rowsB}`] },
          position: i,
          createdAt: instant,
          updatedAt: instant,
        })
        .run();
  });
  return { owner, ownerId };
}

function strip(frame: MobileDatabaseFrame) {
  if (frame.type !== "row") return frame;
  const computed = Object.fromEntries(Object.entries(frame.computed).map(([k, v]) => [k, v.clock ? { ...v, value: "<clock>" } : v]));
  return { ...frame, computed };
}

function expected(db: FastifyInstance["db"], userId: string, selection = { databaseId: "A" }) {
  const access = selectionAccess(db, userId, selection);
  const { frames } = computingOutside(() => projectDatabase(db, userId, selection, access, Date.now()));
  return new Map(frames.map((f) => [mobileDatabaseFrameKey(f), JSON.stringify(strip(f))]));
}

function diff(replica: Map<string, MobileDatabaseFrame>, want: Map<string, string>) {
  const problems: string[] = [];
  for (const [key, json] of want) {
    const have = replica.get(key);
    if (!have) problems.push(`missing ${key}`);
    else if (JSON.stringify(strip(have)) !== json) {
      problems.push(`stale ${key}`);
    }
  }
  for (const key of replica.keys()) if (!want.has(key)) problems.push(`extra ${key}`);
  return problems;
}

for (const seed of [1, 2, 3, 4]) {
  it(`seed ${seed}: device replicas converge to a fresh projection through edits, lost responses and restarts`, async () => {
    const random = rng(seed);
    const pick = <T>(xs: T[]) => xs[Math.floor(random() * xs.length)]!;
    const { owner, ownerId } = await fixture(30, 12);
    let current = app;
    const devices = [] as {
      name: string;
      headers: Record<string, string>;
      refresh: string;
      replica: Map<string, MobileDatabaseFrame>;
      applied?: MobileDatabasePage["cursor"];
      history: { applied: MobileDatabasePage["cursor"]; replica: Map<string, MobileDatabaseFrame> }[];
    }[];
    for (let i = 0; i < 3; i++) {
      const tokens = await signInDevice(new Client(app), owner);
      devices.push({ name: `d${i}`, headers: bearer(tokens.access_token), refresh: tokens.refresh_token, replica: new Map(), history: [] });
    }
    const reader = (d: (typeof devices)[number]) => deviceDatabase(current, d.headers);
    let clock = +instant;
    const tick = () => vi.setSystemTime((clock += 61_000));

    async function request(d: (typeof devices)[number], mode: "projection" | "changes", cursor?: MobileDatabasePage["cursor"]) {
      for (let attempt = 0; ; attempt++) {
        const res = await reader(d)(mode, { databaseId: "A", limit: "3" }, cursor);
        if (res.statusCode === 429 && attempt < 5) {
          tick();
          continue;
        }
        if (res.statusCode === 401 && attempt < 5) {
          const refreshed = await new Client(app).post("/api/oauth/token", {
            grant_type: "refresh_token",
            client_id: MOBILE_CLIENT_ID,
            refresh_token: d.refresh,
            refresh_request_id: newToken(),
          });
          expect(refreshed.statusCode, refreshed.body).toBe(200);
          d.headers = bearer(refreshed.json().access_token);
          d.refresh = refreshed.json().refresh_token;
          continue;
        }
        return res;
      }
    }

    async function run(d: (typeof devices)[number], lossy: boolean): Promise<void> {
      let staged: Map<string, MobileDatabaseFrame> | undefined;
      let mode: "projection" | "changes" = d.applied ? "changes" : "projection";
      let cursor = d.applied;
      for (let guard = 0; guard < 400; guard++) {
        const res = await request(d, mode, cursor);
        if (res.statusCode === 409) {
          const reason = res.json().reason as string;
          if (reason === "grants_changed") d.replica = new Map();
          d.applied = undefined;
          staged = undefined;
          mode = "projection";
          cursor = undefined;
          continue;
        }
        expect(res.statusCode, res.body).toBe(200);
        if (lossy && random() < 0.15) {
          if (random() < 0.5) continue; // retry the same request
          staged = undefined; // abandon the batch and resume from the applied cursor
          mode = d.applied ? "changes" : "projection";
          cursor = d.applied;
          continue;
        }
        const page = res.json() as MobileDatabasePage;
        if (!staged) {
          staged = page.replace || !d.applied ? new Map() : new Map(d.replica);
        }
        for (const change of page.changes) {
          if (change.op === "remove") staged.delete(change.key);
          else {
            staged.set(change.key, change.frame);
          }
        }
        if (!page.more) {
          d.replica = staged;
          d.applied = page.cursor;
          d.history.push({ applied: page.cursor, replica: staged });
          if (d.history.length > 4) d.history.shift();
          return;
        }
        cursor = page.cursor;
        mode = d.applied ? "changes" : "projection";
      }
      throw new Error("poll did not finish");
    }

    async function settle(d: (typeof devices)[number]) {
      for (let i = 0; i < 3; i++) {
        const before = d.applied;
        await run(d, false);
        if (before && JSON.stringify(before) === JSON.stringify(d.applied)) return;
      }
    }

    const sql = app.db.$client;
    let hardDeleted: Record<string, unknown> | undefined;
    let replacement = 0;
    const ops: [string, () => Promise<void> | void][] = [
      ["title", () => void sql.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`t${Math.floor(random() * 4)}`, pick(liveA()))],
      ["number", () => void sql.prepare(`UPDATE pages SET props = json_set(props, '$."a-n"', ?) WHERE id = ?`).run(Math.floor(random() * 5), pick(liveA()))],
      [
        "clear",
        () => void sql.prepare("UPDATE pages SET props = json_set(props, ?, null) WHERE id = ?").run(pick(['$."a-n"', '$."a-r"']), pick(liveA())),
      ],
      [
        "related",
        () =>
          void sql
            .prepare(`UPDATE pages SET props = json_set(props, '$."b-n"', ?) WHERE id = ?`)
            .run(Math.floor(random() * 5), `b${Math.floor(random() * 12)}`),
      ],
      [
        "related-title",
        () => void sql.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`bt${Math.floor(random() * 3)}`, `b${Math.floor(random() * 12)}`),
      ],
      ["trash", () => void sql.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), pick(liveA()))],
      [
        "restore",
        () => {
          const trashed = sql.prepare("SELECT id FROM pages WHERE parent_id = 'A' AND deleted_at IS NOT NULL").pluck().all() as string[];
          if (trashed.length) sql.prepare("UPDATE pages SET deleted_at = NULL WHERE id = ?").run(pick(trashed));
        },
      ],
      [
        "hard-delete",
        () => {
          if (hardDeleted) return;
          const id = pick(liveA());
          hardDeleted = sql.prepare("SELECT * FROM pages WHERE id = ?").get(id) as Record<string, unknown>;
          sql.prepare("DELETE FROM pages WHERE id = ?").run(id);
        },
      ],
      [
        "replace-deleted-row",
        () => {
          if (!hardDeleted) return;
          const row: Record<string, unknown> = { ...hardDeleted, id: `replacement-${replacement++}`, title: "Replacement" };
          const cols = Object.keys(row);
          sql
            .prepare(`INSERT INTO pages (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
            .run(...cols.map((c) => row[c]));
          hardDeleted = undefined;
        },
      ],
      [
        "move",
        async () => {
          const ids = liveA();
          const res = await owner.post(`/api/databases/A/rows/${pick(ids)}/move`, { after: random() < 0.2 ? null : pick(ids) });
          expect([200, 400, 404]).toContain(res.statusCode);
        },
      ],
      [
        "duplicate",
        async () => {
          const res = await owner.post(`/api/databases/A/rows/${pick(liveA())}/duplicate`);
          expect(res.statusCode, res.body).toBe(200);
        },
      ],
      [
        "view",
        () =>
          void sql
            .prepare("UPDATE database_views SET config = ? WHERE id = 'A-v'")
            .run(JSON.stringify({ sorts: random() < 0.5 ? [] : [{ propertyId: "a-n", dir: "asc" }] })),
      ],
      [
        "add-prop",
        () => {
          const id = `x${Math.floor(random() * 1e6)}`;
          sql.prepare("INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES (?, 'A', 'text', ?, '{}', 20)").run(id, id);
        },
      ],
      [
        "remove-prop",
        () => {
          const extras = sql.prepare("SELECT id FROM database_properties WHERE database_id = 'A' AND id LIKE 'x%'").pluck().all() as string[];
          if (extras.length) sql.prepare("DELETE FROM database_properties WHERE id = ?").run(pick(extras));
        },
      ],
      ["retype", () => void sql.prepare("UPDATE database_properties SET type = ?, config = '{}' WHERE id = 'a-n'").run(random() < 0.5 ? "text" : "number")],
      [
        "change-back",
        () => {
          const id = pick(liveA());
          const title = sql.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(id);
          sql.prepare("UPDATE pages SET title = 'temporary' WHERE id = ?").run(id);
          sql.prepare("UPDATE pages SET title = ? WHERE id = ?").run(title, id);
        },
      ],
      ["move-out", () => void sql.prepare("UPDATE pages SET parent_id = 'O' WHERE id = ?").run(pick(liveA()))],
      [
        "link",
        () =>
          void sql
            .prepare(`UPDATE pages SET props = json_set(props, '$."a-r"', json(?)) WHERE id = ?`)
            .run(JSON.stringify([`b${Math.floor(random() * 12)}`]), pick(liveA())),
      ],
    ];
    function liveA() {
      return sql.prepare("SELECT id FROM pages WHERE parent_id = 'A' AND deleted_at IS NULL").pluck().all() as string[];
    }

    for (const d of devices) await run(d, false);
    const failures: string[] = [];
    for (let step = 0; step < 36; step++) {
      tick();
      const edits = 1 + Math.floor(random() * 3);
      for (let e = 0; e < edits; e++) {
        const [, op] = pick(ops);
        await op();
      }
      if (random() < 0.08) {
        current = await buildApp({ db: app.db, config: app.config });
        extra.push(current);
      }
      for (const d of devices) {
        if (d.history.length > 1 && random() < 0.08) {
          // The device lost its last applied batch (crash before persisting) and resumes from an older applied state.
          const older = d.history[Math.floor(random() * (d.history.length - 1))]!;
          d.applied = older.applied;
          d.replica = new Map(older.replica);
        }
        if (random() < 0.7) await run(d, true);
      }
      const projection = expected(app.db, ownerId);
      const browser = await owner.get("/api/databases/A");
      expect(browser.statusCode, browser.body).toBe(200);
      const browserOrder = JSON.stringify(browser.json().database.rows.map((r: { id: string }) => r.id));
      for (const d of devices) {
        await settle(d);
        const problems = diff(d.replica, projection);
        if (problems.length) failures.push(`step ${step} ${d.name}: ${problems.slice(0, 5).join(", ")} (${problems.length})`);
        const order = mobileDatabaseRows(d.replica.values()).map((f) => f.row.id);
        if (JSON.stringify(order) !== browserOrder) failures.push(`step ${step} ${d.name}: order differs from browser`);
      }
    }
    expect(failures).toEqual([]);
  }, 300_000);
}
