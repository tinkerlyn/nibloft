import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPageRole } from "../src/permissions.js";
import { CATALOG_DIGEST_INTERVAL_MS } from "../src/mobile/changes/store.js";
import { catalogReorder } from "../src/mobile/catalog/reorder.js";
import { catalogFixture, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { ordered, pull, snapshot, type Replica } from "./fixtures/mobile-changes.js";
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

function seeded(seed: number) {
  let state = seed;
  return (exclusive: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 0x100000000) * exclusive);
  };
}

it.each([144, 0x5ca7a109])(
  "matches a fresh snapshot through seeded catalog mutations (%s)",
  async (seed) => {
    const f = await catalogFixture(app, admin);
    const viewer = await catalogMember(app, admin, "Viewer");
    const outsider = await catalogMember(app, admin, "Outsider");
    const viewerId = await viewer.id();
    const outsiderId = await outsider.id();
    const groupUser = await f.grouped.id();
    const editorId = await f.editor.id();
    const commenterId = await f.commenter.id();
    const ownerId = await admin.id();
    ok(await admin.put(`/api/workspaces/${f.team}/members`, { userId: viewerId, role: "viewer" }));
    ok(await admin.put(`/api/pages/${f.shared}/shares`, { userId: outsiderId, role: "editor" }));
    const clients = [admin, f.editor, f.commenter, viewer, f.grouped, f.guest, outsider];
    const headers = await Promise.all(clients.map(async (client) => bearer((await signInDevice(anon, client)).access_token)));
    const sqlite = app.db.$client;
    const roll = seeded(seed);
    const group = sqlite.prepare<[], string>("SELECT id FROM groups WHERE name = 'Readers'").pluck().get()!;
    const sharedTwo = await admin.createPage(f.outside, "Independent outsider share", f.hidden);
    const page = (id: string, workspace: string, parent: string | null, kind = "page") =>
      sqlite
        .prepare("INSERT INTO pages (id, workspace_id, title, parent_id, position, kind) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, workspace, `S05 title for ${id} / café 🧪`, parent, roll(12), kind);
    page("s05-moving-root", f.outside, f.shared);
    page("s05-moving-child", f.outside, "s05-moving-root");
    page("s05-moving-grandchild", f.outside, "s05-moving-child");
    const keepRole = sqlite.prepare(`
    INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, ?)
    ON CONFLICT (page_id, user_id) DO UPDATE SET role = excluded.role
  `);
    keepRole.run(sharedTwo, outsiderId, "commenter");
    const guestId = await f.guest.id();
    const callerIds = [ownerId, editorId, commenterId, viewerId, groupUser, guestId, outsiderId];
    const personal = [ownerId, editorId, commenterId, viewerId, groupUser, outsiderId];
    const someone = () => personal[roll(personal.length)]!;
    const known = new Map<string, Set<string>>();
    const pageRows = sqlite.prepare<[], { id: string; title: string }>("SELECT id, title FROM pages");
    const remember = () => {
      for (const { id, title } of pageRows.all()) {
        if (!known.has(id)) known.set(id, new Set());
        if (title.startsWith("S05 title")) known.get(id)!.add(title);
      }
    };

    let base = await Promise.all(headers.map((h) => snapshot(anon, h, 5)));
    let serial = 0;
    let step = 0;
    let rounds = 0;
    let responsePages = 0;
    let removals = 0;
    const created: string[] = [];
    let row: string | null = null;
    const now = Date.now();
    const serverTime = vi.spyOn(Date, "now").mockImplementation(() => now + Math.floor(rounds / 7) * 61_000 + rounds * CATALOG_DIGEST_INTERVAL_MS + step);
    const run = (query: string, ...args: unknown[]) => sqlite.prepare(query).run(...args);
    const operations: Array<() => void> = [
      () => {
        const id = `s05-page-${seed}-${serial++}`;
        const workspace = roll(2) ? f.team : f.outside;
        page(id, workspace, workspace === f.team ? f.second : f.shared);
        created.push(id);
      },
      () => run("UPDATE pages SET title = ? WHERE id = ?", `S05 title rename ${serial++} "□"\n`, roll(2) ? f.first : f.shared),
      () => run("UPDATE pages SET icon = ? WHERE id = ?", `🧪${serial++}`, f.shared),
      () => run("UPDATE pages SET parent_id = ? WHERE id = ?", roll(2) ? sharedTwo : f.hidden, f.childTwo),
      // A single journal event for the root changes inherited access for its entire subtree.
      () => run("UPDATE pages SET parent_id = ? WHERE id = 's05-moving-root'", roll(2) ? f.hidden : f.shared),
      () => run("UPDATE pages SET workspace_id = ?, parent_id = ? WHERE id = ?", ...(roll(2) ? [f.team, f.first] : [f.outside, f.shared]), f.child),
      () =>
        catalogReorder(app.db, () => {
          run("UPDATE pages SET position = ? WHERE parent_id = ?", roll(100), f.second);
          run("UPDATE pages SET position = ? WHERE id = ?", roll(100), "typed-file");
        }),
      () => run("UPDATE pages SET deleted_at = ? WHERE id = ?", Date.now(), f.second),
      () => run("UPDATE pages SET deleted_at = NULL WHERE id = ?", f.second),
      () => {
        if (created.length) run("DELETE FROM pages WHERE id = ?", created.splice(roll(created.length), 1)[0]);
      },
      () => keepRole.run(f.shared, outsiderId, "editor"),
      () => run("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?", f.shared, outsiderId),
      () => keepRole.run(f.shared, outsiderId, roll(2) ? "commenter" : "viewer"),
      () => run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)", group, groupUser),
      () => run("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", group, groupUser),
      () => run("UPDATE page_group_permissions SET role = ? WHERE page_id = ? AND group_id = ?", roll(2) ? "editor" : "viewer", f.shared, group),
      () => {
        const id = `s05-extra-group-${seed}`;
        run("INSERT OR IGNORE INTO groups (id, name) VALUES (?, 'Temporary')", id);
        run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)", id, groupUser);
        run("INSERT OR IGNORE INTO page_group_permissions (group_id, page_id, role) VALUES (?, ?, 'viewer')", id, f.hidden);
      },
      () => run("DELETE FROM groups WHERE id = ?", `s05-extra-group-${seed}`),
      () => run("INSERT OR IGNORE INTO favorites (user_id, page_id, position) VALUES (?, ?, ?)", someone(), row ?? f.first, roll(20)),
      () => run("DELETE FROM favorites WHERE user_id = ? AND page_id IN (?, ?)", someone(), row, f.row),
      () =>
        run(
          "INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?) ON CONFLICT (user_id, page_id) DO UPDATE SET visited_at = excluded.visited_at",
          someone(),
          row ?? f.child,
          Date.now(),
        ),
      () =>
        run(
          "UPDATE users SET home_page_id = ?, inbox_page_id = ?, capture_target = ? WHERE id = ?",
          roll(2) ? f.row : f.first,
          f.inbox,
          JSON.stringify({ pageId: row ?? f.database }),
          someone(),
        ),
      () => {
        row = `s05-row-${seed}-${serial++}`;
        page(row, f.team, f.database, "row");
      },
      () => {
        if (row) run("UPDATE pages SET title = ? WHERE id = ?", `S05 title row ${serial++}`, row);
      },
      () => run("UPDATE workspaces SET name = ? WHERE id = ?", `S05 space ${serial++}`, f.team),
      () => run("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?", f.team, viewerId),
      () => run("INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')", f.team, viewerId),
    ];

    async function check() {
      rounds++;
      remember();
      const next: Replica[] = [];
      for (const [i, h] of headers.entries()) {
        const before = base[i]!;
        const incremental = await pull(anon, h, before, () => 1 + roll(11));
        const fresh = await snapshot(anon, h, 1 + roll(11));
        expect(incremental.watermark.incarnation).toBe(fresh.watermark.incarnation);
        expect(BigInt(incremental.watermark.seq)).toBeLessThanOrEqual(BigInt(fresh.watermark.seq));
        expect(ordered(incremental.entries), `entries at step ${step}, role ${i}`).toEqual(ordered(fresh.entries));
        const visible = new Set<string>();
        for (const entry of fresh.entries) {
          if (entry.type !== "page") continue;
          visible.add(entry.id);
          expect(entry.role, `browser role for ${entry.id} at step ${step}`).toBe(getPageRole(app.db, callerIds[i]!, entry.id));
        }
        for (const payload of incremental.responses) {
          for (const [id, titles] of known) {
            if (visible.has(id)) continue;
            expect(payload).not.toContain(JSON.stringify(id));
            for (const title of titles) expect(payload).not.toContain(JSON.stringify(title));
          }
        }
        const browserSpaces = ok(await clients[i]!.get("/api/workspaces")).workspaces as { id: string }[];
        expect(fresh.entries.flatMap((entry) => (entry.type === "space" ? [entry.id] : [])).sort()).toEqual(browserSpaces.map(({ id }) => id).sort());
        const browserFavorites = ok(await clients[i]!.get("/api/favorites")).pages as { id: string }[];
        expect(
          fresh.entries
            .filter((entry) => entry.type === "favorite")
            .sort((a, b) => a.order - b.order)
            .map((entry) => entry.pageId),
        ).toEqual(browserFavorites.filter(({ id }) => visible.has(id)).map(({ id }) => id));
        removals += incremental.changes.filter((change) => change.type === "remove").length;
        responsePages += incremental.responses.length;
        next.push(incremental);
      }
      base = next;
    }

    remember();
    // Guaranteed isolated retractions before the random mixed operations.
    run("UPDATE pages SET parent_id = ? WHERE id = 's05-moving-root'", f.hidden);
    await check();
    run("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", group, groupUser);
    await check();
    let untilCheck = 3 + roll(9);
    for (let cycle = 0; cycle < 8; cycle++) {
      const pending = [...operations];
      while (pending.length) {
        pending.splice(roll(pending.length), 1)[0]!();
        step++;
        if (--untilCheck === 0) {
          await check();
          untilCheck = 3 + roll(9);
        }
      }
    }
    await check();
    expect(step).toBe(216);
    expect(rounds).toBeGreaterThan(25);
    expect(removals).toBeGreaterThan(25);
    expect(responsePages).toBeGreaterThan(rounds * headers.length);
    serverTime.mockRestore();
  },
  60_000,
);
