import { randomUUID } from "node:crypto";
import type { PageRole } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTokenScope } from "../src/api-tokens.js";
import { canReadAs } from "../src/databases.js";
import { databaseAccess, type DatabaseAccess } from "../src/permissions.js";
import { requireDatabase } from "../src/row-creation.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

let app: FastifyInstance;
let tracker: LeakTracker;
beforeAll(async () => {
  app = await makeApp();
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
});
afterAll(() => app.close());

const access = (account: Account, databaseId = tracker.page.items) => databaseAccess(app.db, tracker.ids[account], databaseId);
type Name = keyof LeakTracker["page"];
/** Of somebody with a part of it. */
const partOf = (account: Account, databaseId?: string) => {
  const found = access(account, databaseId);
  if (found && found.kind !== "part") throw new Error(`${account} has the whole`);
  return found;
};
/** By the names of the test data. */
const named = (byId: ReadonlyMap<string, PageRole>) => {
  const names = new Map(Object.entries(tracker.page).map(([name, id]) => [id, name]));
  return Object.fromEntries([...byId].map(([id, role]) => [names.get(id)!, role]).sort());
};
/** Changes something, and puts it back. */
function during<T>(sql: string, values: unknown[], work: () => T): T {
  app.db.$client.exec("BEGIN");
  try {
    app.db.$client.prepare(sql).run(...values);
    return work();
  } finally {
    app.db.$client.exec("ROLLBACK");
  }
}

describe("what somebody may do with a database", () => {
  const items = (role: PageRole) => ({ inA: role, alone: role, plain: role, moved: role, template: "viewer" });
  const both = (role: PageRole) => ({ a: role, empty: role });
  const part = (projects: object, rows: object, createIn: Name[] = []) => ({
    kind: "part" as const,
    opens: Object.keys(projects).length > 0,
    projects,
    rows,
    createIn,
  });
  const expected: Record<
    Account,
    { kind: DatabaseAccess["kind"]; role?: PageRole; opens?: boolean; projects?: object; rows?: object; more?: object; createIn: string | Name[] }
  > = {
    G: part(both("commenter"), items("commenter")),
    E: part(both("editor"), items("editor"), ["a", "empty"]),
    V: part(both("viewer"), items("viewer")),
    S: part({}, { alone: "editor" }),
    H: part({ a: "editor" }, items("editor"), ["a"]),
    // The template gives them nothing more than they have on the whole.
    T: { kind: "whole", role: "viewer", more: { inA: "editor", alone: "editor", plain: "editor", moved: "editor" }, createIn: ["a"] },
    O: { kind: "whole", role: "full", more: {}, createIn: "anywhere" },
  };
  /** By names, and everything it holds. */
  const told = (found: DatabaseAccess) => {
    const createIn = found.createIn === "anywhere" ? found.createIn : Object.keys(named(new Map([...found.createIn].map((id) => [id, "editor"]))));
    return found.kind === "whole"
      ? { kind: found.kind, role: found.role, more: named(found.more), createIn }
      : { kind: found.kind, opens: found.opens, projects: named(found.projects), rows: named(found.rows), createIn };
  };
  it.each(Object.keys(expected) as Account[])("%s", (account) => {
    const found = access(account)!;
    expect(found.page.id).toBe(tracker.page.items);
    expect(told(found)).toEqual(expected[account]);
    // The better of the two, for each row of a list.
    const { rows, more = rows } = expected[account];
    for (const [name, onRow] of Object.entries(more!)) expect(found.roleOf(tracker.page[name as Name]), name).toBe(onRow);
    expect(found.roleOf(tracker.page.inB)).toBe(found.kind === "whole" ? found.role : null);
  });

  it("has no list that could be taken for that of the other kind", () => {
    // The compiler asks for `kind` first: an empty list of a part means none, and somebody with the whole has no such list.
    const lists = (found: DatabaseAccess) => [
      // @ts-expect-error Only a part has rows,
      found.rows,
      // @ts-expect-error and projects.
      found.projects,
      // @ts-expect-error Only the whole has a role,
      found.role,
      // @ts-expect-error and more on some rows.
      found.more,
    ];
    expect(lists(access("O")!)).toEqual([undefined, undefined, "full", new Map()]);
    expect(lists(access("S")!)).toEqual([new Map([[tracker.page.alone, "editor"]]), new Map(), undefined, undefined]);
  });

  it("knows a row on which an editor of the whole has more", () => {
    const { page, ids } = tracker;
    const editor = "UPDATE page_permissions SET role = 'editor' WHERE page_id = ? AND user_id = ?";
    const found = during(editor, [page.items, ids.T], () => {
      app.db.$client.prepare("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'full')").run(page.inB, ids.T);
      const now = access("T")!;
      return [told(now), now.roleOf(page.inB), now.roleOf(page.inA)];
    });
    expect(found).toEqual([{ kind: "whole", role: "editor", more: { inB: "full" }, createIn: "anywhere" }, "full", "editor"]);
  });

  it("is less with a token that only reads, and nothing with one for another space", () => {
    const as = (scope: { workspaceIds: string[]; readOnly: boolean }) =>
      withTokenScope({ tokenId: "t", name: "T", ...scope }, () => {
        const found = partOf("E");
        return found && { projects: named(found.projects), rows: named(found.rows), createIn: [...found.createIn] };
      });
    expect(as({ workspaceIds: [tracker.workspaceId], readOnly: true })).toEqual({ projects: both("viewer"), rows: items("viewer"), createIn: [] });
    expect(as({ workspaceIds: ["other"], readOnly: false })).toBeNull();
  });

  it("is nothing for a guest while guests are switched off", () => {
    const off = `INSERT INTO instance_settings (id, config, updated_at) VALUES ('default', '{"allowGuests":false}', 0)
      ON CONFLICT (id) DO UPDATE SET config = json_set(config, '$.allowGuests', json('false'))`;
    expect(during(off, [], () => access("G"))).toBeNull();
    expect(during(off, [], () => named(partOf("V")!.rows))).toEqual(items("viewer"));
    expect(access("G")).not.toBeNull();
  });

  it("is nothing where there is no database for them, or it is in the trash", () => {
    const { page } = tracker;
    for (const account of ["G", "S", "O"] as const) {
      expect(access(account, randomUUID())).toBeNull();
      // Pages they can open that aren't one.
      for (const id of [page.alone, page.a]) expect(access(account, id)).toBeNull();
      expect(during("UPDATE pages SET deleted_at = 1 WHERE id = ?", [page.items], () => access(account))).toBeNull();
    }
    expect(access("G", page.notes)).toBeNull();
    expect(partOf("S", page.notes)?.opens).toBe(false);
    // Projects themselves are rows shared on their own.
    expect(named(partOf("G", page.projects)!.rows)).toEqual(both("commenter"));
    expect(partOf("G", page.projects)!.opens).toBe(false);
  });

  it("opens an empty project, and has nothing left once its shares end", () => {
    const { page, ids } = tracker;
    const empty = during("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?", [page.a, ids.V], () => {
      const found = partOf("V")!;
      return [found.opens, found.rows.size, [...found.projects.keys()]];
    });
    expect(empty).toEqual([true, 0, [page.empty]]);
    expect(during("DELETE FROM page_permissions WHERE user_id = ?", [ids.V], () => access("V"))).toBeNull();
  });
});

describe("what a copy remembers of it", () => {
  it("changes with the shares, and not when a row comes or goes", () => {
    const { page, ids } = tracker;
    const now = () => partOf("V")!.grants;
    const before = now();
    expect(now()).toBe(before);
    const rows: [string, unknown[]][] = [
      ["UPDATE pages SET deleted_at = 1 WHERE id = ?", [page.plain]],
      ["DELETE FROM pages WHERE id = ?", [page.inA]],
      ["UPDATE pages SET props = '{}' WHERE id = ?", [page.plain]],
      ["UPDATE pages SET title = 'Renamed' WHERE parent_id = ?", [page.items]],
    ];
    for (const [sql, values] of rows) expect(during(sql, values, now), sql).toBe(before);
    const shares: [string, unknown[]][] = [
      ["DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?", [page.empty, ids.V]],
      ["UPDATE page_permissions SET role = 'commenter' WHERE page_id = ? AND user_id = ?", [page.a, ids.V]],
      ["INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'viewer')", [page.none, ids.V]],
      ["INSERT INTO group_members (group_id, user_id) VALUES ('of-a', ?)", [ids.V]],
      ["UPDATE pages SET deleted_at = 1 WHERE id = ?", [page.a]],
    ];
    const seen = new Set([before]);
    for (const [sql, values] of shares) seen.add(during(sql, values, now));
    expect(seen.size).toBe(shares.length + 1);
    expect(now()).toBe(before);
  });
});

describe("the question behind related rows", () => {
  it("answers for a database and for each of its rows", () => {
    const { page, ids } = tracker;
    const asked = (account: Account) => {
      const canRead = canReadAs(app.db, ids[account]);
      return {
        read: ([page.items, page.sprints, page.projects] as const).map((id) => canRead(id)),
        rows: ([page.inA, page.inB, page.none, page.template] as const).map((id) => canRead.row(page.items, id)),
        grants: canRead.grants(page.items),
        others: [canRead.row(page.sprints, page.sprint), canRead.grants(page.sprints)],
      };
    };
    expect(asked("G")).toEqual({ read: [true, false, true], rows: [true, false, false, true], grants: expect.any(String), others: [false, false] });
    expect(asked("S")).toEqual({ read: [true, false, false], rows: [false, false, false, false], grants: expect.any(String), others: [false, false] });
    // All rows, known or not: with a role on the whole there is nothing to look up.
    expect(asked("T")).toEqual({ read: [true, false, true], rows: [true, true, true, true], grants: true, others: [false, false] });
  });

  it("asks once, and gives the answer of that moment", () => {
    const { page, ids } = tracker;
    const canRead = canReadAs(app.db, ids.V);
    expect(canRead.row(page.items, page.inA)).toBe(true);
    during("DELETE FROM page_permissions WHERE user_id = ?", [ids.V], () => {
      expect(canRead.row(page.items, page.inA)).toBe(true);
      expect(canReadAs(app.db, ids.V)(page.items)).toBe(false);
    });
  });
});

describe("while access to a part is switched off", () => {
  beforeAll(() => usePartialDatabases(false));
  afterAll(() => usePartialDatabases());

  it("somebody without a role on the whole database has nothing of it, and everybody else what they had", () => {
    for (const account of ["G", "E", "V", "S", "H"] as const) {
      expect(access(account), account).toBeNull();
      const canRead = canReadAs(app.db, tracker.ids[account]);
      expect([canRead(tracker.page.items), canRead.row(tracker.page.items, tracker.page.alone), canRead.grants(tracker.page.items)]).toEqual([
        false,
        false,
        false,
      ]);
    }
    expect([access("T"), access("O")]).toMatchObject([
      { kind: "whole", role: "viewer" },
      { kind: "whole", role: "full" },
    ]);
  });
});

it("`requireDatabase` stays closed to a part, with the answer for a database that doesn't exist", () => {
  const asked = (account: Account, id: string) => {
    try {
      return requireDatabase(app.db, tracker.ids[account], id, "viewer").role;
    } catch (error) {
      return { ...(error as object), message: (error as Error).message };
    }
  };
  for (const on of [false, true]) {
    usePartialDatabases(on);
    for (const account of ["G", "E", "V", "S", "H"] as const) {
      const unknown = asked(account, randomUUID());
      expect(unknown).toMatchObject({ statusCode: 404 });
      expect(asked(account, tracker.page.items), account).toEqual(unknown);
    }
    expect(asked("T", tracker.page.items)).toBe("viewer");
  }
});
