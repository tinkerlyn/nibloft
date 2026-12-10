// REVIEW_SEEDS=2000-2299 REVIEW_STEPS=100 pnpm exec vitest run test/mobile-changes-property
import { appendFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  MOBILE_CLIENT_ID,
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesSchema,
  compareMobileCatalogSiblings,
  type PageSummary,
  type WorkspaceSummary,
  type MobileCatalogChange,
  type MobileCatalogChangesInput,
  type MobileCatalogEntry,
} from "@nibloft/shared";
import { getPageRole } from "../src/permissions.js";
import { newToken } from "../src/auth/tokens.js";
import { catalogReorder } from "../src/mobile/catalog/reorder.js";
import { catalogFixture, catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { applyChanges, baselineOf, changesPath, ordered, snapshot, type Replica } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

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
});

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return Math.floor((s / 0x100000000) * n);
  };
}

function seeds(): number[] {
  const spec = process.env.REVIEW_SEEDS ?? "1-3";
  const out: number[] = [];
  for (const part of spec.split(",")) {
    const [a, b] = part.split("-").map(Number);
    for (let i = a!; i <= (b ?? a!); i++) out.push(i);
  }
  return out;
}
const STEPS = Number(process.env.REVIEW_STEPS ?? 80);

it.each(seeds())(
  "seed %s: incremental catalog equals a fresh snapshot; nothing unreadable leaks",
  async (seed) => {
    const roll = rng(seed * 2654435761);
    const pick = <T>(xs: T[]) => xs[roll(xs.length)]!;
    const f = await catalogFixture(app, admin);
    const viewer = await catalogMember(app, admin, "Viewer");
    const outsider = await catalogMember(app, admin, "Outsider");
    const ownerId = await admin.id();
    const viewerId = await viewer.id();
    const outsiderId = await outsider.id();
    const groupedId = await f.grouped.id();
    const editorId = await f.editor.id();
    const commenterId = await f.commenter.id();
    const guestId = await f.guest.id();
    ok(await admin.put(`/api/workspaces/${f.team}/members`, { userId: viewerId, role: "viewer" }));
    ok(await admin.put(`/api/pages/${f.shared}/shares`, { userId: outsiderId, role: "editor" }));
    const desktopSpace = await catalogSpace(admin, "Desktop test space");
    ok(await admin.put(`/api/workspaces/${desktopSpace}/members`, { userId: editorId, role: "editor" }));
    const names = ["owner", "editor", "commenter", "viewer", "grouped", "guest", "outsider"];
    const clients = [admin, f.editor, f.commenter, viewer, f.grouped, f.guest, outsider];
    const callerIds = [ownerId, editorId, commenterId, viewerId, groupedId, guestId, outsiderId];
    const pairs = await Promise.all(clients.map((c) => signInDevice(anon, c)));
    const headers = pairs.map((p) => bearer(p.access_token));
    async function refresh(i: number) {
      const res = await anon.post("/api/oauth/token", {
        grant_type: "refresh_token",
        client_id: MOBILE_CLIENT_ID,
        refresh_token: pairs[i]!.refresh_token,
        refresh_request_id: newToken(),
      });
      if (res.statusCode !== 200) throw new Error(`refresh ${res.statusCode} ${res.body}`);
      pairs[i] = res.json();
      headers[i] = bearer(pairs[i]!.access_token);
    }
    async function snap(i: number, limit: number) {
      try {
        return await snapshot(anon, headers[i]!, limit);
      } catch (e) {
        if (!String(e).includes("access_token_expired")) throw e;
        await refresh(i);
        return await snapshot(anon, headers[i]!, limit);
      }
    }
    const sqlite = app.db.$client;
    const run = (q: string, ...a: unknown[]) => {
      try {
        return sqlite.prepare(q).run(...a);
      } catch (e) {
        if (/page_type_leaf|constraint|cycle/i.test(String(e))) return;
        throw e;
      }
    };
    const group = sqlite.prepare<[], string>("SELECT id FROM groups WHERE name = 'Readers'").pluck().get()!;
    run("INSERT INTO groups (id, name) VALUES ('g2', 'Second')");
    const sharedTwo = sqlite.prepare<[], string>("SELECT id FROM pages WHERE title = 'Shared second root'").pluck().get()!;
    run("INSERT INTO group_members (group_id, user_id) VALUES ('g2', ?), ('g2', ?)", viewerId, outsiderId);

    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const tick = (ms: number) => (now += ms);

    let serial = 0;
    const spaces = [f.team, f.outside];
    const allPages = () => sqlite.prepare<[], { id: string; workspace_id: string }>("SELECT id, workspace_id FROM pages WHERE kind <> 'block'").all();
    const created: string[] = [];
    const parentless: string[] = [];
    const users = [ownerId, editorId, commenterId, viewerId, groupedId, outsiderId, guestId];
    const roles = ["viewer", "commenter", "editor", "full"];
    const groupUsers = users.filter((id) => id !== guestId);
    const pickRow = (table: string) => {
      const rows = sqlite.prepare<[], number>(`SELECT rowid FROM ${table} ORDER BY rowid`).pluck().all();
      return rows.length ? pick(rows) : null;
    };
    const anyPage = () => pick(allPages()).id;
    const mkPage = (parent: string | null, kind = "page") => {
      const ws = parent ? (sqlite.prepare<[string], string>("SELECT workspace_id FROM pages WHERE id = ?").pluck().get(parent) ?? pick(spaces)) : pick(spaces);
      const id = `rv-${seed}-${serial++}`;
      run("INSERT INTO pages (id, workspace_id, title, parent_id, position, kind) VALUES (?, ?, ?, ?, ?, ?)", id, ws, `RV title ${id}`, parent, roll(20), kind);
      created.push(id);
      return id;
    };
    // Seed a few nested pages under both grant boundaries.
    for (let i = 0; i < 6; i++) mkPage(pick([f.shared, f.hidden, f.first, f.second, f.child, null]));

    const ops: Array<[string, () => unknown]> = [
      ["create", () => void mkPage(pick([anyPage(), anyPage(), null]))],
      ["create-under-created", () => created.length && void mkPage(pick(created))],
      ["rename", () => run("UPDATE pages SET title = ? WHERE id = ?", `RV title rename ${serial++} /\\"`, anyPage())],
      ["icon", () => run("UPDATE pages SET icon = ? WHERE id = ?", pick([null, "🧪", `i${serial++}`]), anyPage())],
      [
        "move",
        () => {
          const id = pick(created.length ? created : [f.child]);
          const parent = pick([anyPage(), anyPage(), null]);
          if (parent === id) return;
          const ws = parent ? sqlite.prepare<[string], string>("SELECT workspace_id FROM pages WHERE id = ?").pluck().get(parent)! : pick(spaces);
          run("UPDATE pages SET parent_id = ?, workspace_id = ? WHERE id = ?", parent, ws, id);
        },
      ],
      ["move-fixture", () => run("UPDATE pages SET parent_id = ? WHERE id = ?", pick([f.hidden, f.hidden, f.shared]), f.childTwo)],
      ["reorder", () => catalogReorder(app.db, () => run("UPDATE pages SET position = ? WHERE id = ?", roll(50), anyPage()))],
      ["trash", () => run("UPDATE pages SET deleted_at = ? WHERE id = ?", now, anyPage())],
      ["restore", () => run("UPDATE pages SET deleted_at = NULL WHERE id = ?", anyPage())],
      ["delete-one", () => created.length && run("DELETE FROM pages WHERE id = ?", created.splice(roll(created.length), 1)[0])],
      [
        "delete-subtree",
        () => {
          if (!created.length) return;
          const root = created[roll(created.length)]!;
          run(
            "WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT p.id FROM pages p JOIN t ON p.parent_id = t.id) DELETE FROM pages WHERE id IN (SELECT id FROM t)",
            root,
          );
          for (let i = created.length - 1; i >= 0; i--) if (!sqlite.prepare("SELECT 1 FROM pages WHERE id = ?").get(created[i]!)) created.splice(i, 1);
        },
      ],
      [
        "share",
        () =>
          run(
            "INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (page_id, user_id) DO UPDATE SET role = excluded.role",
            anyPage(),
            pick(users),
            pick(roles),
          ),
      ],
      ["unshare", () => run("DELETE FROM page_permissions WHERE rowid = ?", pickRow("page_permissions"))],
      ["group-add", () => run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)", pick([group, "g2"]), pick(groupUsers))],
      ["group-remove", () => run("DELETE FROM group_members WHERE rowid = ?", pickRow("group_members"))],
      [
        "group-grant",
        () =>
          run(
            "INSERT INTO page_group_permissions (group_id, page_id, role) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role",
            pick([group, "g2"]),
            anyPage(),
            pick(roles),
          ),
      ],
      ["group-ungrant", () => run("DELETE FROM page_group_permissions WHERE rowid = ?", pickRow("page_group_permissions"))],
      [
        "group-space",
        () =>
          run(
            "INSERT OR REPLACE INTO workspace_group_members (workspace_id, group_id, role) VALUES (?, ?, ?)",
            pick(spaces),
            pick([group, "g2"]),
            pick(["viewer", "editor"]),
          ),
      ],
      ["group-space-remove", () => run("DELETE FROM workspace_group_members WHERE rowid = ?", pickRow("workspace_group_members"))],
      [
        "group-delete-recreate",
        () => {
          run("DELETE FROM groups WHERE id = 'g2'");
          run("INSERT INTO groups (id, name) VALUES ('g2', 'Second')");
          run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES ('g2', ?)", pick(groupUsers));
        },
      ],
      ["favorite", () => run("INSERT OR IGNORE INTO favorites (user_id, page_id, position) VALUES (?, ?, ?)", pick(users), anyPage(), roll(30))],
      ["unfavorite", () => run("DELETE FROM favorites WHERE rowid = ?", pickRow("favorites"))],
      [
        "visit",
        () =>
          run(
            "INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?) ON CONFLICT (user_id, page_id) DO UPDATE SET visited_at = excluded.visited_at",
            pick(users),
            anyPage(),
            now + roll(1000),
          ),
      ],
      [
        "home-inbox-capture",
        () => {
          const u = pick(users);
          const which = roll(3);
          if (which === 0) run("UPDATE users SET home_page_id = ? WHERE id = ?", pick([anyPage(), null]), u);
          if (which === 1) run("UPDATE users SET inbox_page_id = ? WHERE id = ?", pick([anyPage(), null]), u);
          if (which === 2) run("UPDATE users SET capture_target = ? WHERE id = ?", pick([JSON.stringify({ pageId: anyPage() }), null]), u);
        },
      ],
      ["row-plain", () => void mkPage(f.database, "row")],
      [
        "row-referenced",
        () => {
          const r = mkPage(pick([f.database, f.outsideDatabase]), "row");
          run("INSERT OR IGNORE INTO favorites (user_id, page_id, position) VALUES (?, ?, ?)", pick(users), r, roll(30));
        },
      ],
      ["space-rename", () => run("UPDATE workspaces SET name = ?, icon = ? WHERE id = ?", `RV space ${serial++}`, pick([null, "🌲"]), pick(spaces))],
      [
        "membership",
        () => {
          const u = pick([editorId, commenterId, viewerId, groupedId, outsiderId]);
          const s = pick(spaces);
          if (roll(2)) run("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?", s, u);
          else run("INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)", s, u, pick(["viewer", "commenter", "editor"]));
        },
      ],
      [
        "guest-toggle",
        () => {
          run(
            "INSERT INTO instance_settings (id, config, updated_at) VALUES ('default', '{\"allowGuests\":false}', 0) ON CONFLICT (id) DO UPDATE SET config = json_set(coalesce(config, '{}'), '$.allowGuests', json('false'))",
          );
          run("UPDATE instance_settings SET config = json_set(config, '$.allowGuests', json('true')) WHERE id = 'default'");
        },
      ],
      [
        "hidden-in",
        () => {
          const id = pick(created.length ? created : [f.childTwo]);
          const target = pick([f.shared, f.child, sharedTwo, f.first]);
          if (target === id) return;
          const ws = sqlite.prepare<[string], string>("SELECT workspace_id FROM pages WHERE id = ?").pluck().get(target);
          if (ws) run("UPDATE pages SET parent_id = ?, workspace_id = ? WHERE id = ?", target, ws, id);
        },
      ],
      [
        "hidden-in-out",
        () => {
          const id = pick(created.length ? created : [f.childTwo]);
          const target = pick([f.shared, f.child, sharedTwo, f.first]);
          if (target === id) return;
          const before = sqlite
            .prepare<[string], { parent_id: string | null; workspace_id: string }>("SELECT parent_id, workspace_id FROM pages WHERE id = ?")
            .get(id);
          const ws = sqlite.prepare<[string], string>("SELECT workspace_id FROM pages WHERE id = ?").pluck().get(target);
          if (!before || !ws) return;
          run("UPDATE pages SET parent_id = ?, workspace_id = ? WHERE id = ?", target, ws, id);
          run("UPDATE pages SET title = ? WHERE id = ?", `RV title inout ${serial++}`, id);
          run("UPDATE pages SET parent_id = ?, workspace_id = ? WHERE id = ?", pick([f.hidden, before.parent_id]), pick([f.outside, before.workspace_id]), id);
        },
      ],
      [
        "grant-ancestor",
        () => {
          const parent = sqlite.prepare<[string], string | null>("SELECT parent_id FROM pages WHERE id = ?").pluck().get(anyPage());
          if (parent)
            run(
              "INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (page_id, user_id) DO UPDATE SET role = excluded.role",
              parent,
              pick(users),
              pick(roles),
            );
        },
      ],
      [
        "group-grant-ancestor",
        () => {
          const parent = sqlite.prepare<[string], string | null>("SELECT parent_id FROM pages WHERE id = ?").pluck().get(anyPage());
          if (parent)
            run(
              "INSERT INTO page_group_permissions (group_id, page_id, role) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role",
              pick([group, "g2"]),
              parent,
              pick(roles),
            );
        },
      ],
      [
        "move-space-root",
        () => {
          const id = pick(created.length ? created : [f.childTwo]);
          run("UPDATE pages SET parent_id = NULL, workspace_id = ? WHERE id = ?", pick(spaces), id);
        },
      ],
      [
        "equal-position",
        () => {
          const id = anyPage();
          const sib = sqlite
            .prepare<[string, string], number>("SELECT position FROM pages WHERE parent_id IS (SELECT parent_id FROM pages WHERE id = ?) AND id <> ? LIMIT 1")
            .pluck()
            .get(id, id);
          if (sib !== undefined) run("UPDATE pages SET position = ? WHERE id = ?", sib, id);
        },
      ],
      [
        "mixed-batch",
        () =>
          sqlite.transaction(() => {
            run("UPDATE pages SET title = ? WHERE id = ?", `RV title mixed ${serial++}`, f.hidden);
            run("UPDATE pages SET title = ? WHERE id = ?", `RV title mixed ${serial++}`, pick([f.child, f.shared, f.first, anyPage()]));
          })(),
      ],
      [
        "row-child",
        () => {
          const row = sqlite.prepare<[], string>("SELECT id FROM pages WHERE kind = 'row' ORDER BY rowid").pluck().all();
          if (row.length) void mkPage(pick(row));
        },
      ],
      [
        "trash-restore-hidden",
        () => {
          run("UPDATE pages SET deleted_at = ? WHERE id = ?", now, pick([f.hidden, f.shared, f.first]));
          if (roll(2)) run("UPDATE pages SET deleted_at = NULL WHERE id IN (?, ?, ?)", f.hidden, f.shared, f.first);
        },
      ],
      [
        "delete-granted",
        () => {
          const id = sqlite.prepare<[], string>("SELECT page_id FROM page_permissions WHERE page_id LIKE 'rv-%' ORDER BY rowid").pluck().all();
          if (id.length) {
            const victim = pick(id);
            run("DELETE FROM pages WHERE id = ?", victim);
            const k = created.indexOf(victim);
            if (k >= 0) created.splice(k, 1);
          }
        },
      ],
      [
        "desktop-delete-parent",
        async () => {
          const parent = `rv-${seed}-${serial++}`;
          run("INSERT INTO pages (id, workspace_id, title) VALUES (?, ?, ?)", parent, desktopSpace, `RV title ${parent}`);
          const child = mkPage(parent);
          if (roll(2)) run("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'viewer')", child, pick(users));
          run("UPDATE pages SET deleted_at = ? WHERE id = ?", now, parent);
          const reply = ok(
            await admin.post(`/api/sync/${desktopSpace}/push`, { peer: "property-test", changes: [{ entity: "page", id: parent, deleted: true }] }),
          );
          expect(reply.applied).toBe(1);
          expect(sqlite.prepare("SELECT parent_id FROM pages WHERE id = ?").pluck().get(child)).toBe(parent);
          parentless.push(child);
          run("UPDATE pages SET title = ? WHERE id = ?", `RV title renamed ${child}`, child);
        },
      ],
      [
        "edit-move-trash-parentless",
        () => {
          if (!parentless.length) return;
          const id = pick(parentless);
          const action = roll(3);
          if (action === 0) run("UPDATE pages SET title = ? WHERE id = ?", `RV title orphan ${serial++}`, id);
          if (action === 1) run("UPDATE pages SET parent_id = ?, workspace_id = ?, deleted_at = NULL WHERE id = ?", pick([f.hidden, f.shared]), f.outside, id);
          if (action === 2) run("UPDATE pages SET deleted_at = ? WHERE id = ?", now, id);
        },
      ],
      ["sidebar", () => run("UPDATE users SET sidebar_hidden = ? WHERE id = ?", pick(["[]", '["shared"]', '["capture","favorites"]']), pick(users))],
    ];

    const replicas: Replica[] = [];
    for (const i of headers.keys()) {
      tick(7_000);
      replicas.push(await snap(i, 50));
    }
    const stats = { reads: 0, pages: 0, removes: 0, batchChanged: 0, abandoned: 0, continuedPastUnrelated: 0, resets: {} as Record<string, number>, ops: 0 };
    const log: string[] = [];

    function checkLeak(i: number, body: string, ctx: string) {
      // Every page ID referenced by a response must be readable by the caller right now.
      const userId = callerIds[i]!;
      const ids = new Set<string>();
      for (const m of body.matchAll(/"((?:rv-\d+-\d+)|[0-9a-f-]{36}|typed-[a-z-]+|internal-block)"/g)) ids.add(m[1]!);
      const spacesOf = new Set(sqlite.prepare<[], string>("SELECT id FROM workspaces").pluck().all());
      for (const id of ids) {
        if (spacesOf.has(id) || callerIds.includes(id)) continue;
        const exists = sqlite.prepare("SELECT 1 FROM pages WHERE id = ?").get(id);
        if (!exists) continue; // checked below via titles
        const role = getPageRole(app.db, userId, id);
        expect(role, `${ctx}: leaked unreadable page ${id} to ${names[i]}`).not.toBeNull();
      }
      for (const { id, title } of sqlite.prepare<[], { id: string; title: string }>("SELECT id, title FROM pages WHERE title LIKE 'RV title%'").all()) {
        if (body.includes(JSON.stringify(title)) && getPageRole(app.db, userId, id) === null) throw new Error(`${ctx}: leaked title of ${id} to ${names[i]}`);
      }
    }

    const debugBodies: string[] = [];
    async function post(i: number, input: MobileCatalogChangesInput) {
      if (input.baseline !== undefined) tick(7_000);
      let res = await anon.post(changesPath, input, headers[i]);
      if (res.statusCode === 401 && res.json().error === "access_token_expired") {
        await refresh(i);
        res = await anon.post(changesPath, input, headers[i]);
      }
      checkLeak(i, res.body, `seed ${seed} step ${stats.ops}`);
      if (process.env.REVIEW_DEBUG) debugBodies.push(`${res.statusCode} ${res.body.slice(0, 300)}`);
      return res;
    }

    async function checkOrder(i: number, ctx: string) {
      const entries = replicas[i]!.entries;
      const browser = clients[i]!;
      const wsRes = await browser.get("/api/workspaces");
      if (wsRes.statusCode !== 200) return;
      const workspaces: WorkspaceSummary[] = wsRes.json().workspaces;
      for (const space of [...workspaces.map(({ id }) => id), null]) {
        const route = space ? `/api/workspaces/${space}/pages` : "/api/pages/shared";
        const r = await browser.get(route);
        if (r.statusCode !== 200) continue;
        const browserPages: PageSummary[] = r.json().pages;
        const tree = entries.filter(
          (entry): entry is Extract<MobileCatalogEntry, { type: "page" }> =>
            entry.type === "page" && entry.tree?.section === (space ? "space" : "shared") && (!space || entry.workspaceId === space),
        );
        const keys = new Map(tree.map((entry) => [entry.id, entry.tree!.parentId]));
        const sorted = browserPages.filter(({ id }) => keys.has(id)).sort((a, b) => a.position - b.position);
        const joined = new Set(sorted.map(({ id }) => id));
        for (const parent of new Set(keys.values())) {
          const web = [...new Set(sorted.filter(({ id }) => keys.get(id) === parent).map(({ id }) => id))];
          const device = tree
            .filter((entry) => joined.has(entry.id) && keys.get(entry.id) === parent)
            .sort(compareMobileCatalogSiblings)
            .map(({ id }) => id);
          expect(device, `${ctx}: order ${names[i]} ${route} parent ${parent}`).toEqual(web);
        }
      }
    }

    async function sync(i: number) {
      const ctx = `seed ${seed} step ${stats.ops} caller ${names[i]}`;
      for (let attempt = 0; attempt < 6; attempt++) {
        const replica = replicas[i]!;
        let input: MobileCatalogChangesInput = {
          fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
          watermark: replica.watermark,
          limit: 1 + roll(roll(2) ? 5 : 500),
        };
        if (roll(3)) input.baseline = baselineOf(replica.entries);
        const changes: MobileCatalogChange[] = [];
        debugBodies.length = 0;
        let done = false;
        let restart = false;
        while (!done) {
          const res = await post(i, input);
          if (res.statusCode === 409) {
            const err = res.json();
            if (err.reason === "baseline_required") {
              input = { ...input, baseline: baselineOf(replica.entries) } as MobileCatalogChangesInput;
              if ("cursor" in input) throw new Error(`${ctx}: baseline_required on continuation`);
              continue;
            }
            if (err.reason === "batch_changed" || err.reason === "batch_unavailable") {
              stats.batchChanged++;
              restart = true;
              break;
            }
            stats.resets[err.reason] = (stats.resets[err.reason] ?? 0) + 1;
            tick(7_000);
            replicas[i] = await snap(i, 50);
            return;
          }
          if (res.statusCode === 429) {
            tick(61_000);
            restart = true;
            break;
          }
          if (res.statusCode !== 200) throw new Error(`${ctx}: ${res.statusCode} ${res.body}`);
          const body = mobileCatalogChangesSchema.parse(res.json());
          stats.pages++;
          changes.push(...body.changes);
          if (!body.more) {
            expect(body.watermark, ctx).not.toBeNull();
            const entries = applyChanges(replica.entries, changes);
            const firstRemove = changes.findIndex((c) => c.type === "remove");
            expect(firstRemove === -1 || firstRemove === 0, `${ctx}: remove not first`).toBe(true);
            if (firstRemove === 0) stats.removes++;
            replicas[i] = { entries, watermark: body.watermark! };
            done = true;
            break;
          }
          // Abandon midway sometimes.
          if (roll(6) === 0) {
            stats.abandoned++;
            restart = true;
            break;
          }
          // Interleave other users' writes between pages.
          if (roll(3) === 0) {
            const [name, op] = pick(ops);
            await op();
            stats.ops++;
            log.push(`between-pages:${name}`);
          }
          input = { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, cursor: body.cursor, limit: 1 + roll(roll(2) ? 5 : 500) };
        }
        if (done) {
          stats.reads++;
          const fresh = await snap(i, 50 + roll(400));
          // A batch that continued past unrelated events ends at its target; the fresh projection must still match.
          expect(replicas[i]!.watermark.incarnation, `${ctx}: incarnation`).toBe(fresh.watermark.incarnation);
          expect(BigInt(replicas[i]!.watermark.seq) <= BigInt(fresh.watermark.seq), `${ctx}: watermark ahead`).toBe(true);
          if (replicas[i]!.watermark.seq !== fresh.watermark.seq) stats.continuedPastUnrelated++;
          if (process.env.REVIEW_DEBUG && JSON.stringify(ordered(replicas[i]!.entries)) !== JSON.stringify(ordered(fresh.entries))) {
            const freshIds = new Set(fresh.entries.map((e) => JSON.stringify(e)));
            const extra = replicas[i]!.entries.filter((e) => !freshIds.has(JSON.stringify(e)));
            console.log("DEBUG extra", JSON.stringify(extra));
            console.log(
              "DEBUG prior watermark",
              replica.watermark.seq,
              "new",
              replicas[i]!.watermark.seq,
              "fresh",
              fresh.watermark.seq,
              "responses",
              JSON.stringify(debugBodies),
            );
            for (const e of extra)
              if (e.type === "page") {
                console.log(
                  "DEBUG page now",
                  JSON.stringify(
                    sqlite
                      .prepare(
                        "WITH RECURSIVE up(id, parent_id, workspace_id, deleted_at, kind, d) AS (SELECT id, parent_id, workspace_id, deleted_at, kind, 0 FROM pages WHERE id = ? UNION ALL SELECT p.id, p.parent_id, p.workspace_id, p.deleted_at, p.kind, d+1 FROM up JOIN pages p ON p.id = up.parent_id) SELECT * FROM up",
                      )
                      .all(e.id),
                  ),
                );
                console.log(
                  "DEBUG grants",
                  JSON.stringify(sqlite.prepare("SELECT * FROM effective_page_permissions WHERE user_id = ?").all(callerIds[i])),
                  "members",
                  JSON.stringify(sqlite.prepare("SELECT * FROM effective_workspace_members WHERE user_id = ?").all(callerIds[i])),
                );
              }
            console.log(
              "DEBUG events",
              JSON.stringify(sqlite.prepare("SELECT * FROM mobile_catalog_changes WHERE seq > ? ORDER BY seq").all(replica.watermark.seq)),
            );
          }
          expect(ordered(replicas[i]!.entries), `${ctx}: entries (ops: ${log.slice(-12).join(",")})`).toEqual(ordered(fresh.entries));
          if (roll(3) === 0) await checkOrder(i, ctx);
          return;
        }
        if (!restart) throw new Error("unreachable");
      }
      // Could not complete in six attempts: fine for liveness accounting, but record it.
      stats.resets.gaveUp = (stats.resets.gaveUp ?? 0) + 1;
    }

    for (let step = 0; step < STEPS; step++) {
      const n = 1 + roll(4);
      for (let k = 0; k < n; k++) {
        const [name, op] = pick(ops);
        await op();
        stats.ops++;
        log.push(name);
      }
      const who = roll(3) === 0 ? [...callerIds.keys()] : [roll(callerIds.length)];
      for (const i of who) {
        tick(500);
        await sync(i);
      }
    }
    for (const i of callerIds.keys()) {
      await sync(i);
      const entries = replicas[i]!.entries;
      const browser = clients[i]!;
      const workspaces: WorkspaceSummary[] = ok(await browser.get("/api/workspaces")).workspaces;
      for (const space of [...workspaces.map(({ id }) => id), null]) {
        const route = space ? `/api/workspaces/${space}/pages` : "/api/pages/shared";
        const browserPages: PageSummary[] = ok(await browser.get(route)).pages;
        // Test ordering among the same visible siblings. The existing catalog parity test
        // checks the complete tree, including Home and workspace attachment rules.
        const tree = entries.filter(
          (entry): entry is Extract<MobileCatalogEntry, { type: "page" }> =>
            entry.type === "page" && entry.tree?.section === (space ? "space" : "shared") && (!space || entry.workspaceId === space),
        );
        const keys = new Map(tree.map((entry) => [entry.id, entry.tree!.parentId]));
        const sorted = browserPages.filter(({ id }) => keys.has(id)).sort((a, b) => a.position - b.position);
        const joined = new Set(sorted.map(({ id }) => id));
        for (const parent of new Set(keys.values())) {
          const web = [...new Set(sorted.filter(({ id }) => keys.get(id) === parent).map(({ id }) => id))];
          const device = tree
            .filter((entry) => joined.has(entry.id) && keys.get(entry.id) === parent)
            .sort(compareMobileCatalogSiblings)
            .map(({ id }) => id);
          expect(device, `seed ${seed}, ${names[i]}, ${route}, sibling list ${parent}`).toEqual(web);
        }
      }
    }
    if (process.env.REVIEW_SUMMARY_FILE) appendFileSync(process.env.REVIEW_SUMMARY_FILE, JSON.stringify({ seed, ...stats }) + "\n");
  },
  600_000,
);
