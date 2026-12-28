import type { CellValue, DatabaseRow } from "@nibloft/shared";
import { expect, it } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { MAX_BYTES, MAX_RELATION_VALUES } from "../src/mobile/database/limits.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { makeTracker, type TrackerDatabase } from "./tracker.js";

const rowsOf = async (client: Client, { id }: TrackerDatabase) => (await client.get(`/api/databases/${id}`)).json().database.rows as DatabaseRow[];

it("builds a tracker of 500 linked items", { timeout: 60_000 }, async () => {
  const app = await makeApp();
  try {
    const admin = await setupAdmin(app);
    const mate = await inviteUser(app, admin, { name: "Mate", email: "mate@example.test", password: "mate-password" });
    const tracker = await makeTracker(admin, { items: 500, projects: 8, sprints: 6, linked: 0.6, people: [mate], comments: 0.1 });
    const { items, projects, sprints } = tracker;
    const [itemRows, projectRows, sprintRows] = [await rowsOf(admin, items), await rowsOf(admin, projects), await rowsOf(admin, sprints)];
    expect([itemRows.length, projectRows.length, sprintRows.length]).toEqual([500, 8, 6]);

    const links = (rows: DatabaseRow[], column: string) => rows.flatMap((row) => (row.values[column] as string[] | null) ?? []).length;
    const { Project, Sprint, parent, children, blockedBy, blocks } = items.columns;
    const linksOfItems = [Project, Sprint, parent, children, blockedBy, blocks].map((column) => links(itemRows, column!));
    expect(linksOfItems).toEqual([500, 500, 300, 300, 300, 300]);
    expect(links(projectRows, projects.columns["Work items"]!)).toBe(500);
    expect(links(sprintRows, sprints.columns["Work items"]!)).toBe(500);

    for (const name of ["ID", "Status", "Type", "Priority", "Assignee", "Estimate", "Labels", "Start", "Due"])
      expect(
        itemRows.filter((row) => row.values[items.columns[name]!] == null),
        name,
      ).toEqual([]);
    expect(itemRows.map((row) => row.values[items.columns.ID!])).toEqual(itemRows.map((_, i) => i + 1));
    expect(new Set(itemRows.flatMap((row) => row.values[items.columns.Assignee!] as string[]))).toEqual(new Set([await admin.id(), await mate.id()]));
    expect(app.db.$client.prepare("SELECT count(*) FROM comments").pluck().get()).toBe(50);

    // An iPad keeps the whole database. Its copy grows evenly with the items, so this says that 3,000 of them still fit.
    const session = await signInDevice(new Client(app), admin);
    const read = deviceDatabase(app, bearer(session.access_token));
    let copied = 0;
    for (let page = responsePage(await read("projection", { databaseId: items.id })); ;) {
      copied += page.changes.reduce((sum, change) => sum + Buffer.byteLength(JSON.stringify(change)) + 1, 0);
      if (!page.more) break;
      page = responsePage(await read("projection", { databaseId: items.id }, page.cursor));
    }
    expect((copied / 500) * 3_000).toBeLessThan(MAX_BYTES);
    expect((linksOfItems.reduce((sum, count) => sum + count) / 500) * 3_000).toBeLessThan(MAX_RELATION_VALUES);
  } finally {
    await app.close();
  }
});

it("makes the same content from the same seed, with texts of the length asked for", { timeout: 60_000 }, async () => {
  const app = await makeApp();
  try {
    const admin = await setupAdmin(app);
    const make = async (seed: number): Promise<{ page: string; rows: CellValue[][] }> => {
      const { items } = await makeTracker(admin, { items: 20, projects: 2, sprints: 2, seed, summaryLength: 300, textLength: 2_000 });
      const rows = await rowsOf(admin, items);
      const page = (await admin.get(`/api/pages/${items.rows[0]}/content`)).body;
      const names = ["Status", "Type", "Priority", "Labels", "Estimate", "Start", "Due", "Summary"];
      return { page, rows: rows.map((row) => [row.title, ...names.map((name) => row.values[items.columns[name]!] ?? null)]) };
    };
    const first = await make(7);
    expect(first.page.length).toBeGreaterThan(2_000);
    for (const row of first.rows) expect((row.at(-1) as string).length).toBeGreaterThan(290);
    expect((await make(7)).rows).toEqual(first.rows);
    expect((await make(8)).rows).not.toEqual(first.rows);
  } finally {
    await app.close();
  }
});

it("shares single projects with accounts outside the space, ready for access that follows the project", { timeout: 60_000 }, async () => {
  const app = await makeApp();
  try {
    const admin = await setupAdmin(app);
    const outside = await inviteUser(app, admin, { name: "Outside", email: "outside@example.test", password: "outside-password" });
    const { items, projects } = await makeTracker(admin, { items: 40, projects: 4, shared: [{ client: outside, projects: 2, role: "commenter" }] });
    const status = async (id: string) => (await outside.get(`/api/pages/${id}`)).statusCode;
    expect(await Promise.all(projects.rows.map(status))).toEqual([200, 200, 404, 404]);
    expect(await Promise.all(items.rows.map(status))).toEqual(items.rows.map(() => 404));
    usePartialDatabases();
    const owner = await admin.id();
    app.db.transaction((tx) => setAccessColumn(tx, owner, items.id, items.columns.Project!));
    const inShared = (await rowsOf(admin, items)).map(({ values }) => projects.rows.indexOf((values[items.columns.Project!] as string[])[0]!) < 2);
    expect(new Set(inShared).size).toBe(2);
    expect(await Promise.all(items.rows.map(status))).toEqual(inShared.map((shared) => (shared ? 200 : 404)));
  } finally {
    await app.close();
  }
});
