import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { openDb } from "../src/db/index.js";
import { groupMembers, groups, pageGroupPermissions, pagePermissions, pages, users, workspaceGroupMembers, workspaceMembers, workspaces } from "../src/db/schema.js";
import { getChain, getPageChains, getPageRole, pageReader, pageRolesForReaders } from "../src/permissions.js";
import { withTokenScope, type TokenScope } from "../src/api-tokens.js";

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
      for (const id of W) db.insert(workspaces).values({ id, name: id, kind: r() < 0.3 ? "personal" : "shared" }).run();
      const G = ["g0", "g1", "g2"];
      for (const id of G) db.insert(groups).values({ id, name: id }).run();
      for (const g of G) for (const u of U) if (r() < 0.3) db.insert(groupMembers).values({ groupId: g, userId: u }).run();
      const wsRoles = ["owner", "editor", "commenter", "viewer"] as const;
      for (const w of W) {
        for (const u of U) if (r() < 0.35) db.insert(workspaceMembers).values({ workspaceId: w, userId: u, role: pick(wsRoles) }).run();
        for (const g of G) if (r() < 0.3) db.insert(workspaceGroupMembers).values({ workspaceId: w, groupId: g, role: pick(["editor", "commenter", "viewer"] as const) }).run();
      }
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
        for (const u of U) if (r() < 0.04) db.insert(pagePermissions).values({ pageId: p.id, userId: u, role: pick(pageRoles) }).onConflictDoNothing().run();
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
      for (const scope of scopes) {
        withTokenScope(scope, () => {
          const all = pageRolesForReaders(db, U, ids);
          for (const u of U) {
            const one = pageRolesForReaders(db, [u], ids);
            const reader = pageReader(db, u, ids);
            for (const id of ids) {
              const expected = getPageRole(db, u, id);
              expect(all(u, id), `${JSON.stringify(scope)} ${u} ${id}`).toBe(expected);
              expect(one(u, id), `${u} ${id}`).toBe(expected);
              expect(reader(id), `${u} ${id}`).toBe(!!expected && expected !== null);
              compared++;
            }
          }
          // Asking about ids not passed in answers null, never someone else's role.
          expect(pageRolesForReaders(db, U, [])("u0", "p0")).toBeNull();
        });
      }
      expect(compared).toBe(4 * U.length * ids.length);
      db.$client.close();
    });
  }
});
