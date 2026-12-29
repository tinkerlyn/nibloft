import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseProperty, DatabaseRow } from "../src/databases.js";
import { closingOptions, isLinkColumn, LINK_KINDS, LINK_SECTION, linkedIds, linkedRowOf, linkGroups, newLinkedValues } from "../src/link-kinds.js";
import { LINK_ROLES, type LinkRole } from "../src/property-meanings.js";

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  type,
  name: id,
  config,
  position: 0,
});
const status = column("status", "status", {
  options: [
    { id: "open", name: "Open", color: "gray", group: "todo" },
    { id: "done", name: "Done", color: "green", group: "done" },
    { id: "dropped", name: "Dropped", color: "red", group: "done" },
  ],
});
const link = (role: LinkRole) => column(role, "relation", { databaseId: "db", role, twinPropertyId: LINK_ROLES[role].twin });
const project = column("project", "relation", { databaseId: "projects" });
const key = column("key", "unique_id", { prefix: "WEB" });
const links = LINK_SECTION.map(link);
const properties = [column("title", "title"), project, key, status, ...links];
const row = (id: string, values: DatabaseRow["values"] = {}, more: Partial<DatabaseRow> = {}) =>
  ({ id, title: `Title ${id}`, icon: null, pageType: "document", values, ...more }) as unknown as DatabaseRow;

test("the section has a place for every kind of link, and for no other column", () => {
  assert.deepEqual([...LINK_SECTION].sort(), Object.values(LINK_KINDS).flat().sort());
  assert.deepEqual(properties.filter(isLinkColumn), links);
});

test("a link shows what the columns of its reader tell, and nothing of a column they aren't sent", () => {
  const done = row("a", { key: 12, status: "done" });
  assert.deepEqual(linkedRowOf(properties, done), {
    id: "a",
    title: "Title a",
    icon: null,
    pageType: "document",
    key: "WEB-12",
    status: status.config.options![1],
    done: true,
  });
  const open = linkedRowOf(properties, row("b", { status: "open" }));
  assert.deepEqual([open.done, open.holdsUp, open.key], [false, true, undefined]);
  const bare = linkedRowOf([properties[0]!, ...links], done);
  assert.deepEqual(bare, { id: "a", title: "Title a", icon: null, pageType: "document", done: null });
});

test("links are grouped by kind in one order, and leave out rows that weren't sent", () => {
  const values = { blockedBy: ["c", "hidden", "a"], children: ["c", "a"], related: null };
  const rows = [row("a"), row("b"), row("c")].map((one) => linkedRowOf(properties, one));
  const groups = linkGroups(properties, values, rows);
  assert.deepEqual(
    groups.map(({ role }) => role),
    [...LINK_SECTION],
  );
  const of = (role: LinkRole) => groups.find((group) => group.role === role)!.rows.map(({ id }) => id);
  // As they were linked, but sub-items as the database has them.
  assert.deepEqual([of("blockedBy"), of("children"), of("related"), of("blocks")], [["c", "a"], ["a", "c"], [], []]);
  assert.deepEqual(linkedIds(properties, values), ["c", "hidden", "a"]);
  assert.deepEqual(
    linkGroups([status, link("related")], { related: ["b"] }, rows).map(({ role }) => role),
    ["related"],
  );
});

test("a new item is linked from its own side, and keeps the project that the ID counts by", () => {
  const from = { id: "me", values: { project: ["p"], status: "open" } };
  for (const role of LINK_SECTION) assert.deepEqual(newLinkedValues(properties, from, role), { [LINK_ROLES[role].twin]: ["me"] });
  const counting = properties.map((p) => (p === key ? column("key", "unique_id", { numberBy: { relationPropertyId: "project", keyPropertyId: "k" } }) : p));
  assert.deepEqual(newLinkedValues(counting, from, "blockedBy"), { project: ["p"], blocks: ["me"] });
  assert.deepEqual(newLinkedValues(counting, { id: "me", values: {} }, "related"), { related: ["me"] });
  assert.equal(newLinkedValues([status], from, "blocks"), null);
});

test("a duplicate can be given a status that says done, where there is a status", () => {
  assert.deepEqual(
    closingOptions(properties).map(({ id }) => id),
    ["done", "dropped"],
  );
  assert.deepEqual(closingOptions([link("duplicates")]), []);
});
