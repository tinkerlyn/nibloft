import { describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { openDb } from "../src/db/index.js";
import {
  groupMembers,
  groups,
  pageGroupPermissions,
  pagePermissions,
  pages,
  policies,
  teamAccessRevocations,
  teamMembers,
  teams,
  users,
  workspaceGroupMembers,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
import { getChain, getPageChains, getPageRole, pageReader, pageRolesForReaders } from "../src/permissions.js";
import { withTokenScope, type TokenScope } from "../src/api-tokens.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("batched page roles", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`equals getPageRole on generated corpus ${seed}`, () => {
      const r = rng(seed);
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
      const db = openDb(":memory:");
      const U = Array.from({ length: 8 }, (_, i) => `u${i}`);
      for (const id of U) db.insert(users).values({ id, name: id, email: `${id}@x.test`, passwordHash: "x" }).run();
      const W = Array.from({ length: 4 }, (_, i) => `w${i}`);
      for (const id of W) db.insert(workspaces).values({ id, name: id, kind: "shared" }).run();
      const G = ["g0", "g1", "g2"];
      for (const id of G) db.insert(groups).values({ id, name: id }).run();
      for (const g of G) for (const u of U) if (r() < 0.3) db.insert(groupMembers).values({ groupId: g, userId: u }).run();
      const wsRoles = ["owner", "editor", "commenter", "viewer"] as const;
      for (const w of W) {
        for (const u of U) if (r() < 0.35) db.insert(workspaceMembers).values({ workspaceId: w, userId: u, role: pick(wsRoles) }).run();
        for (const g of G) if (r() < 0.3) db.insert(workspaceGroupMembers).values({ workspaceId: w, groupId: g, role: pick(["editor", "commenter", "viewer"] as const) }).run();
      }
      // People from outside, who only have shares, and spaces of teams: some take grants inside the team alone, some
      // turn guests away, and some people's access has ended or waits for a place.
      const guests = ["guest0", "guest1", "guest2"];
      for (const id of guests) db.insert(users).values({ id, name: id, email: `${id}@x.test`, passwordHash: "x", role: "guest" }).run();
      const T = ["t0", "t1"];
      for (const id of T) {
        db.insert(teams).values({ id, name: id }).run();
        if (r() < 0.5) db.insert(policies).values({ scopeKey: `team:${id}`, teamId: id, revision: 1, limits: {}, features: { guests: false } }).run();
        for (const u of U) {
          const state = r();
          if (state < 0.4) db.insert(teamMembers).values({ teamId: id, userId: u, role: "member" }).run();
          else if (state < 0.55) db.insert(teamMembers).values({ teamId: id, userId: u, role: "member", waitingId: `${id}${u}`, waitingSince: new Date() }).run();
          else if (state < 0.75) db.insert(teamAccessRevocations).values({ teamId: id, userId: u }).run();
        }
      }
      for (const w of W) if (r() < 0.6) db.insert(workspaceOwnership).values({ workspaceId: w, teamId: pick(T), teamGrantsOnly: r() < 0.5 }).run();
      const everyone = [...U, ...guests];
      const P: { id: string; ws: string }[] = [];
      for (let i = 0; i < 160; i++) {
        const parent = P.length && r() < 0.75 ? pick(P) : null;
        const ws = parent ? (r() < 0.05 ? pick(W) : parent.ws) : pick(W);
        const kind = pick(["page", "page", "page", "database", "row", "block"] as const);
        const id = `p${i}`;
        db.insert(pages).values({
          id,
          workspaceId: ws,
          parentId: parent?.id ?? null,
          kind,
          title: id,
          deletedAt: r() < 0.08 ? new Date() : null,
          template: r() < 0.05,
        }).run();
        P.push({ id, ws });
      }
      // A dangling parent and a cycle, as damaged data might have.
      db.run(sql`PRAGMA foreign_keys = OFF`);
      db.insert(pages).values({ id: "orphan", workspaceId: "w0", parentId: "missing-parent", kind: "page", title: "o" }).run();
      db.insert(pages).values({ id: "cyc-a", workspaceId: "w1", parentId: "cyc-b", kind: "page", title: "a" }).run();
      db.insert(pages).values({ id: "cyc-b", workspaceId: "w1", parentId: "cyc-a", kind: "page", title: "b" }).run();
      const pageRoles = ["full", "editor", "commenter", "viewer"] as const;
      for (const p of P) {
        for (const u of everyone) if (r() < 0.04) db.insert(pagePermissions).values({ pageId: p.id, userId: u, role: pick(pageRoles) }).onConflictDoNothing().run();
        for (const g of G) if (r() < 0.03) db.insert(pageGroupPermissions).values({ pageId: p.id, groupId: g, role: pick(pageRoles) }).onConflictDoNothing().run();
      }
      const ids = [...P.map((p) => p.id), "orphan", "cyc-a", "cyc-b", "does-not-exist"];

      for (const id of ids.filter((x) => x !== "does-not-exist")) {
        const batch = getPageChains(db, [id, ids[0]!]).get(id) ?? [];
        expect(batch, id).toEqual(getChain(db, id));
      }
      const scopes: (TokenScope | null)[] = [
        null,
        { tokenId: "t", name: "t", workspaceIds: ["w0", "w2"], readOnly: false },
        { tokenId: "t", name: "t", workspaceIds: W, readOnly: true },
        { tokenId: "t", name: "t", workspaceIds: [], readOnly: false },
      ];
      let compared = 0;
      let refused = 0;
      for (const [scope, allowGuests] of [...scopes.map((scope) => [scope, true] as const), [null, false] as const]) {
        saveInstanceSettings(db, { ...getInstanceSettings(db), allowGuests });
        withTokenScope(scope, () => {
          const all = pageRolesForReaders(db, everyone, ids);
          for (const u of everyone) {
            const one = pageRolesForReaders(db, [u], ids);
            const reader = pageReader(db, u, ids);
            for (const id of ids) {
              const expected = getPageRole(db, u, id);
              expect(all(u, id), `${JSON.stringify(scope)} ${u} ${id}`).toBe(expected);
              expect(one(u, id), `${u} ${id}`).toBe(expected);
              expect(reader(id), `${u} ${id}`).toBe(!!expected && expected !== null);
              if (!allowGuests && guests.includes(u) && !expected) refused++;
              compared++;
            }
          }
          // Asking about ids not passed in answers null, never someone else's role.
          expect(pageRolesForReaders(db, U, [])("u0", "p0")).toBeNull();
        });
      }
      expect(compared).toBe(5 * everyone.length * ids.length);
      expect(refused).toBe(guests.length * ids.length);
      db.$client.close();
    });
  }
});
