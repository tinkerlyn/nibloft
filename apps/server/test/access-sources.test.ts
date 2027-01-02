import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { partialDatabases } from "../src/permissions.js";

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = (dir: string): string[] =>
  fs
    .readdirSync(path.join(server, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(ts|mts|js|mjs|sql)$/.test(file))
    .map((file) => path.posix.join(dir, file.split(path.sep).join("/")));
const read = (file: string) => fs.readFileSync(path.join(server, file), "utf8");
/** How often each file of the server names one of these, in SQL or through Drizzle, comments and imports included. */
const uses = (names: RegExp) =>
  Object.fromEntries(
    files("src")
      .map((file) => [file, read(file).match(names)?.length ?? 0] as const)
      .filter(([, count]) => count),
  );

/**
 * Who can read or change a page is asked of `effective_page_access`, through permissions.ts wherever possible. The
 * shares themselves (`page_permissions`, `page_group_permissions` and `effective_page_permissions`, which joins the two)
 * leave out the rows somebody reaches through an access column. A use of them belongs here only when it means the shares
 * themselves, with the reason. If it asks who may see something, it is a mistake: use the other view.
 */
const shares: Record<string, [count: number, reason: string]> = {
  "src/db/schema.ts": [8, "Defines them"],
  "src/permissions.ts": [
    19,
    'What is shared with somebody by itself: for "Shared with me", to find their rows and projects of a database, and the databases of their projects (whose roles then come from the other view), to say from when on they see the past of a row, and in which spaces they have something (keys are looked for there, and search refreshes the text of cells there). Also by which project somebody reads a row, which is told to their iPad; and whose projects those are that a live event is about; and what a share of a project gives on its items, for whoever shares it on. And says which view to use',
  ],
  "src/routes/pages.ts": [31, "Shares pages, and lists the shares"],
  "src/routes/admin.ts": [6, "Lists the shares of guests for administrators"],
  "src/groups.ts": [6, "Lists what is shared with a group"],
  "src/guests.ts": [4, "Shares the page of an invitation"],
  "src/users.ts": [4, "The people of a shared page: who it is shared with, and by whom. Whom an item names is no reason: the list has e-mail addresses"],
  "src/events.ts": [
    8,
    "Tells who gains or loses a share; who has one at all, and on which pages, before the role on what changed is asked; and who has one in a space where a feature was switched, to ask again (somebody who reads by an access column holds one: of the project, in that space)",
  ],
  "src/project-access.ts": [10, "Lists who a project itself is shared with, for an owner, before access to the items follows their project"],
  "src/project-sharing.ts": [
    13,
    "Lists for an item who its project is shared with; finds who of them sees an item that comes into the project, whose rights are then asked of the other view; and counts the projects somebody has one by one",
  ],
  "src/guest-policy-sql.ts": [2, "In which spaces guests have something: a project and its items are in one"],
  "src/machine/team-access.ts": [4, "Removes the shares of somebody who leaves a team"],
  "src/mobile/catalog/projection.ts": [2, "In which order the iPad's sidebar lists what is shared"],
  "src/mobile/catalog/rights.ts": [1, "What the iPad's sidebar lists, before the rows reached through it are added from the other view"],
  "src/mobile/changes/relevance.ts": [1, "The same for what changed: the rows a change leads to are added from the other view"],
  "src/mobile/catalog/trash.ts": [1, "Asks for full access, which no access column gives"],
  "src/mobile/library/links.ts": [1, "Whose links change when a row comes into a project or leaves it: a share of the project itself gives its rows"],
  "src/mobile/library/metadata.ts": [3, "The people of users.ts, as the iPad stores them; and in which spaces somebody has something"],
  "src/mobile/parity/account-admin/delete-account.ts": [2, "Which shares an account leaves behind"],
};
const advice = "A new or removed use of the shares themselves. Who can read a page is asked of effective_page_access: see the comment on `shares` in this file";

it("asks who can read a page of the view that knows every way to it", () => {
  expect(
    uses(/effective_page_permissions|effectivePagePermissions|page_permissions|pagePermissions|page_group_permissions|pageGroupPermissions/gi),
    advice,
  ).toEqual(Object.fromEntries(Object.entries(shares).map(([file, [count]]) => [file, count])));
});

/** Views and triggers are code too, and the server may read them under names of their own. A merged migration never changes. */
const migrations: Record<string, string> = {
  "migrations/0001_pages_and_sharing.sql": "Makes the shares with people",
  "migrations/0047_groups.sql": "Makes the shares with groups, and the view of both",
  "migrations/0076_team_access_revocations.sql": "That view again",
  "migrations/0079_team_workspace_grants.sql": "That view again",
  "migrations/0080_team_groups.sql": "That view again; and removes the shares with a team's groups from a page that leaves the team",
  "migrations/0087_team_member_limit.sql": "That view again, as it is today",
  "migrations/0098_access_columns.sql": "Access through a column: its tables and triggers, and the view of every way to a page",
  "migrations/mobile/0004_s04_catalog.sql": "Tells devices of changed shares; and which rows anything refers to, not for whom",
  "migrations/mobile/0005.01_s05_relevance.sql": "Tells devices of changed shares",
  "migrations/mobile/0031_s18_library_device_api.sql": "Tells devices of changed shares",
  "migrations/mobile/0042_s26_project_journal.sql": "Tells devices which row came into a project or left it, and of the setting itself. Writes none of them",
};

it("knows every migration that reads the shares, or writes what follows from an access column", () => {
  const names = /page_permissions|page_group_permissions|effective_page_|access_columns|row_scope/i;
  expect(
    files("migrations")
      .filter((file) => names.test(read(file)))
      .sort(),
    "A new view must not give the shares another name, nor a new trigger write row_scopes: see `shares`. Otherwise add the migration, with the reason",
  ).toEqual(Object.keys(migrations).sort());
});

it("writes an access column in one place, and what follows from it nowhere", () => {
  expect(uses(/access_columns|accessColumns/gi)).toEqual({
    "src/access-columns.ts": 7,
    "src/db/row-scopes.ts": 6,
    "src/db/schema.ts": 3,
    // Whether any page that is moved, or put in the trash, can end an editing session by it.
    "src/collab.ts": 2,
    // Whether a change is to a database of which somebody may have a part, or to one with its projects; and that a database became one, or no more.
    "src/part-events.ts": 8,
    // Reads which database the projects of one are in (`databaseAccess`), the other way round (`databasesOfProjectsQuery`), with the column for whoever shares one (`databasesFollowing`), and which column it is (`accessColumnOf`); and all pairs, for live events.
    "src/permissions.ts": 5,
    // Asks whether the rows of a database are projects that give access.
    "src/row-rights.ts": 1,
  });
  expect(Object.keys(uses(/row_scopes|rowScopes|row_scope_past|rowScopePast|row_scope_source/gi)).sort()).toEqual([
    "src/access-columns.ts",
    // Hears of them, to look again at the pages that are open.
    "src/collab.ts",
    // Checks them at the start.
    "src/db/index.ts",
    "src/db/row-scopes.ts",
    "src/db/schema.ts",
    // Only asks whether a row points anywhere.
    "src/events.ts",
    // Finds the items of somebody's projects that have pages below them, and those a change leads to. Their roles come from the view.
    "src/mobile/catalog/rights.ts",
    "src/mobile/changes/relevance.ts",
    // Hears of them, to tell those who had an item, and those who have it now.
    "src/part-events.ts",
    // The rows of somebody's projects (`databaseAccess`), and since when they are in them (`historyStart`).
    "src/permissions.ts",
    // Whether an item that came into a project has a past its people aren't shown.
    "src/project-sharing.ts",
  ]);
});

it("leaves access to a part of a database switched off, but for the tests that ask for it", () => {
  // The value in the code: this file never turns it on.
  expect(partialDatabases).toEqual({ on: false });
  expect(uses(/partialDatabases/g)).toEqual({
    // Setting the column, reading the setting and asking who it concerns, whether it can be set (for the setup of a tracker), whether a copy lacks it, and showing the past of an item to those who came to it later.
    "src/access-columns.ts": 8,
    // Also the names of tokens, and that others have access from above: what is told of a page shared by itself stays as it is; and of which databases somebody has a part.
    "src/permissions.ts": 7,
    // Whether a row in the iPad's list names a database that isn't in it.
    "src/mobile/catalog/projection.ts": 2,
    // Which sections of a layout come with the first project: for devices, to start over then.
    "src/presentations.ts": 2,
    // Writing with rights on a part: nowhere else is asked whether they count.
    "src/row-rights.ts": 13,
  });
  const tests = files("test").filter((file) => file !== "test/access-sources.test.ts" && /partialDatabases\b.*\bon\b.*=/.test(read(file)));
  expect(tests).toEqual(["test/helpers.ts"]);
  expect(read("test/helpers.ts").match(/partialDatabases\.on = on/g)).toHaveLength(1);
});
