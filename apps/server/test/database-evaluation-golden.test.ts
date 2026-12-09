import { readFileSync, writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import {
  CALC_FUNCTIONS,
  dependencyProps,
  registerFormulaFunction,
  subItemProps,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type PropertyConfig,
  type PropertyType,
} from "@nibloft/shared";
import { listProperties, listRowPages, toRow } from "../src/databases.js";
import { databaseProperties, pages } from "../src/db/schema.js";
import { inviteUser, makeApp, setupAdmin } from "./helpers.js";

const fixture = new URL("../../../packages/shared/test/fixtures/database-evaluation.json", import.meta.url);
const clock = "2026-03-08T04:30:00.000Z";
const timeZone = "America/New_York";
const options: NonNullable<PropertyConfig["options"]> = [
  { id: "p", name: "Été", color: "gray" },
  { id: "q", name: "Zulu", color: "green" },
];
const quote = JSON.stringify;
const prop = (name: string) => `prop(${quote(name)})`;

type Response = Awaited<ReturnType<Awaited<ReturnType<typeof setupAdmin>>["get"]>>;
const json = (res: Response) => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};

function projection(data: Pick<DatabaseData, "rows" | "related" | "rollupTargets">) {
  return {
    rows: data.rows.map(({ id, values }) => ({ id, values })),
    related: data.related,
    rollupTargets: data.rollupTargets,
  };
}

// Run with NIBLOFT_DATABASE_GOLDEN_OUT=/absolute/path to record candidate bytes.
it("matches the pre-extraction database evaluation golden byte for byte", async () => {
  const previousZone = process.env.TZ;
  process.env.TZ = timeZone;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(clock));
  const app = await makeApp();
  const cases: Record<string, unknown> = {};
  const databases: Record<string, { properties: DatabaseProperty[]; rows: Pick<DatabaseRow, "id" | "title" | "icon" | "pageType" | "values">[] }> = {};
  const aliases = new Map<string, string>();
  let unregister = () => {};

  try {
    const owner = await setupAdmin(app);
    const viewer = await inviteUser(app, owner, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice", locale: "en" });
    const [workspaceId, ownerId, viewerId] = await Promise.all([owner.personalWorkspace(), owner.id(), viewer.id()]);
    aliases.set(ownerId, "boris");
    aliases.set(viewerId, "alice");
    json(await viewer.patch("/api/auth/me", { dateOrder: "dmy" }));
    const settings = json(await owner.get("/api/admin/settings")).settings;
    json(await owner.put("/api/admin/settings", { ...settings, weekStart: "sunday" }));

    async function database(name: string) {
      const { id } = json(await owner.post("/api/databases", { workspaceId, title: name })).database as DatabaseData;
      aliases.set(id, name);
      // Deterministic columns and rows allow the fixture to preserve value and row order.
      app.db.delete(databaseProperties).where(eq(databaseProperties.databaseId, id)).run();
      return id;
    }
    function field(databaseId: string, name: string, type: PropertyType, config: PropertyConfig = {}, position?: number) {
      const id = `${aliases.get(databaseId)}.${name}`;
      app.db
        .insert(databaseProperties)
        .values({ id, databaseId, name, type, config, position: position ?? listProperties(app.db, databaseId).length })
        .run();
      return id;
    }
    const formula = (db: string, name: string, expression: string, position?: number) => field(db, name, "formula", { expression }, position);
    function seed(parentId: string, title: string, props: Record<string, unknown> = {}, options: Partial<typeof pages.$inferInsert> = {}) {
      const id = `${aliases.get(parentId)}.${title || "blank"}`;
      app.db
        .insert(pages)
        .values({
          id,
          kind: "row",
          parentId,
          workspaceId,
          title,
          props,
          position: listRowPages(app.db, parentId).length,
          createdAt: new Date("2026-03-08T06:30:00Z"),
          updatedAt: new Date("2026-11-01T06:30:00Z"),
          ...options,
        })
        .run();
      return id;
    }
    function raw(db: string, name = aliases.get(db)!) {
      const properties = listProperties(app.db, db);
      databases[name] = {
        properties,
        rows: listRowPages(app.db, db).map((stored) => {
          const { id, title, icon, pageType, values } = toRow(stored, properties);
          return { id, title, icon, pageType, values };
        }),
      };
    }

    const target = await database("targets");
    const title = field(target, "Title", "title");
    const cells: [string, PropertyType, unknown, unknown?, PropertyConfig?][] = [
      ["Text", "text", "é2", ""],
      ["Number", "number", 12345.625, 0],
      ["Currency", "currency", 12.5, -12.5],
      ["Percent", "percent", 0.125, 0.25],
      ["Date", "date", { start: "2026-03-08T01:30", end: "2026-03-08T03:30" }, { start: "2026-01-31", end: null }],
      ["Select", "select", "p", "retired", { options }],
      ["Status", "status", "q", "retired", { options }],
      ["Multi", "multi_select", ["q", "retired", "p"], [], { options }],
      ["Checked", "checkbox", true, false],
      ["URL", "url", "https://example.com"],
      ["Email", "email", "a@example.com"],
      ["Phone", "phone", "+31 123"],
      ["People", "person", [viewerId, "deleted-user"], []],
      ["Files", "file", [{ id: "invoice", name: "Invoice.pdf" }], []],
      ["Created", "created_time", null],
      ["Edited", "last_edited_time", null],
      ["Author", "created_by", null],
      ["Editor", "last_edited_by", null],
      ["ID", "unique_id", 5, 6],
      ["Prefixed ID", "unique_id", 5, 6, { prefix: "DOC" }],
      ["Button", "button", null, "legacy button"],
      ["Plugin cell", "plugin", '{"stars":5}', "", { plugin: { id: "rating", type: "stars" } }],
    ];
    const full: Record<string, unknown> = {};
    const partial: Record<string, unknown> = {};
    for (const [name, type, value, other, config] of cells) {
      const p = field(target, name, type, config);
      full[p] = value;
      partial[p] = other ?? null;
    }
    for (const [name] of [["Title"], ...cells]) formula(target, `Read ${name}`, prop(name));
    formula(target, "First", 'prop("Second") + 1', -3);
    formula(target, "Second", 'prop("Number") + 1');
    formula(target, "Self cycle", 'prop("Self cycle")');
    formula(target, "B cycle", 'prop("A cycle")', -2);
    formula(target, "A cycle", 'prop("B cycle")');
    formula(target, "Downstream cycle", 'prop("B cycle")');
    formula(target, "Lazy self", 'if(false, prop("Lazy self"), 10)');
    formula(target, "Syntax", "2 +");
    formula(target, "Type error", 'sqrt("wrong type")');
    formula(target, "Infinity", "0 ^ -1");
    formula(target, "Missing", 'prop("Deleted")');
    const rename = field(target, "Rename me", "number");
    formula(target, "Rename follower", 'prop("Rename me")');
    formula(target, "Empty expression", " ");
    formula(target, "Whole range end", 'if(empty(prop("Date")), "", dateEnd(prop("Date")))');
    formula(target, "DST hours", 'if(empty(prop("Date")), 0, dateBetween(dateEnd(prop("Date")), dateStart(prop("Date")), "hours"))');
    formula(target, "DST fold", 'dateAdd(parseDate("2026-11-01T00:30"), 1, "hours")');
    formula(target, "DST gap", 'dateAdd(parseDate("2026-03-08T01:30"), 1, "hours")');
    formula(target, "DST offset", 'formatDate(prop("Edited"), "YYYY-MM-DD HH:mm")');
    formula(target, "Month end", 'dateAdd(parseDate("2026-01-31"), 1, "months")');
    formula(target, "Locale date", 'formatDate(parseDate("2026-01-31"), "DD MMMM YYYY")');
    formula(target, "Numeric date text", 'format(parseDate("2026-01-31"))');
    formula(target, "Date order", 'parseDate("03/04/2026")');
    formula(target, "ISO week", 'week(parseDate("2026-01-04"))');
    formula(target, "Clock instant", "now()");
    formula(target, "Clock day", "today()");
    formula(target, "Collation", 'join(sort(["z", "é10", "E2", "é1"]), "|")');
    formula(target, "Localized number", 'format(prop("Number"))');
    formula(target, "Localized number tie", "format(12345.62500000005)");
    formula(target, "Localized boolean", 'format(prop("Checked"))');
    const pluginExpression = 'goldeneval(prop("Number"))';
    unregister = registerFormulaFunction("goldeneval", { min: 1, max: 1, help: "", run: ([value]) => (typeof value === "number" ? value * 2 : null) });
    formula(target, "Plugin function", pluginExpression);
    const a = seed(target, "Full", { ...full, [rename]: 7 }, { createdBy: ownerId, updatedBy: viewerId, icon: "🌿" });
    const b = seed(target, "", partial, { createdBy: viewerId, updatedBy: null });
    const c = seed(target, "Legacy", { "targets.Date": { start: "invalid" }, "targets.Number": "legacy", "targets.Checked": "true", "targets.ID": 0 });
    const trashed = seed(target, "Trashed", full, { deletedAt: new Date(clock) });
    const direct = (id: string) => `/api/databases/${id}`;
    json(await owner.patch(`${direct(target)}/properties/${rename}`, { name: "Renamed" }));

    const source = await database("source");
    field(source, "Title", "title");
    const relation = field(source, "Targets", "relation", { databaseId: target, twinPropertyId: "targets.Back" });
    field(target, "Back", "relation", { databaseId: source, twinPropertyId: relation });
    formula(target, "Back count", 'length(prop("Back"))');
    const oneWay = field(source, "One way", "relation", { databaseId: target });
    const peer = field(source, "Peer", "relation", { databaseId: source });
    formula(source, "Nested visible labels", 'join(prop("Targets").prop("Back").flat(), ", ")');
    formula(source, "Titles", 'prop("Targets")');
    formula(source, "Mapped", 'map(prop("Targets"), current.prop("Second"))');
    formula(source, "Related title", 'prop("Targets").prop("Title")');
    formula(source, "Related missing", 'prop("Targets").prop("No such column")');
    formula(source, "Shallow twin", 'prop("Targets").prop("Back count")');
    formula(source, "One-way titles", 'prop("One way")');

    const targets = listProperties(app.db, target).filter((p) => p.id === title || cells.some(([name]) => p.id === `targets.${name}`) || p.name === "Second");
    for (const p of targets) {
      for (const fn of ["show_original", ...CALC_FUNCTIONS]) {
        field(source, `${p.name} ${fn}`, "rollup", { relationPropertyId: relation, targetPropertyId: p.id, rollupFunction: fn });
      }
    }
    formula(source, "From rollup", 'prop("Currency sum") + prop("Number count_all")');
    formula(source, "Original coercion", 'prop("People show_original")');
    field(source, "Invalid rollup", "rollup", { relationPropertyId: relation, targetPropertyId: "targets.Back", rollupFunction: "count_all" });
    const x = seed(source, "Mixed", { [relation]: [a, b, trashed, "unknown-row", c], [oneWay]: [b, a], [peer]: ["source.Mixed"] });
    seed(source, "Empty", { [relation]: [], [oneWay]: null });
    app.db
      .update(pages)
      .set({ props: { ...full, [rename]: 7, "targets.Back": [x] } })
      .where(eq(pages.id, a))
      .run();

    const tasks = await database("tasks");
    field(tasks, "Title", "title");
    const structure = json(await owner.put(`${direct(tasks)}/structure`, { subItems: true, dependencies: true })).properties as DatabaseProperty[];
    const sub = subItemProps(structure)!;
    const dependencies = dependencyProps(structure)!;
    for (const column of [sub.parent, sub.children, dependencies.blocks, dependencies.blockedBy]) {
      aliases.set(column.id, `tasks.${column.config.role}`);
    }
    const hours = field(tasks, "Hours", "number");
    const check = field(tasks, "Done", "checkbox");
    field(tasks, "Total", "rollup", { relationPropertyId: sub.children.id, targetPropertyId: hours, rollupFunction: "sum" });
    field(tasks, "Done share", "rollup", { relationPropertyId: sub.children.id, targetPropertyId: check, rollupFunction: "percent_checked" });
    formula(tasks, "Remaining", 'prop("Total") * (1 - prop("Done share") / 100)');
    formula(tasks, "Prerequisites", prop(dependencies.blockedBy.name));
    const parent = seed(tasks, "Parent");
    const child = seed(tasks, "Child", { [hours]: 4, [check]: true });
    const next = seed(tasks, "Next", { [hours]: 8, [check]: false });
    // Use real row edits so the structure handler writes both twins.
    json(await owner.patch(`${direct(tasks)}/rows/${child}`, { values: { [sub.parent.id]: [parent], [dependencies.blocks.id]: [next] } }));
    json(await owner.patch(`${direct(tasks)}/rows/${next}`, { values: { [sub.parent.id]: [parent] } }));

    const preferences = await database("preferences");
    field(preferences, "Title", "title");
    const day = field(preferences, "Day", "date");
    for (const name of [
      "Date order",
      "ISO week",
      "Clock instant",
      "Clock day",
      "Locale date",
      "Numeric date text",
      "DST fold",
      "DST gap",
      "Collation",
      "Localized number tie",
    ]) {
      const expression = listProperties(app.db, target).find((p) => p.name === name)!.config.expression!;
      formula(preferences, name, expression);
    }
    formula(preferences, "Larger set", 'dateBetween(prop("Day"), today(), "days")');
    for (let i = 0; i < 128; i++) {
      seed(preferences, `Day ${i}`, { [day]: { start: `2026-03-${String((i % 31) + 1).padStart(2, "0")}` } });
    }
    raw(preferences);
    raw(target, "targets renamed");
    const capture = async (
      label: string,
      db: string,
      options: { reader?: typeof owner; row?: string; input?: string; plugin?: boolean; visible?: string[] } = {},
    ) => {
      const reader = options.reader ?? owner;
      const response = json(await reader.get(`${direct(db)}${options.row ? `/rows/${options.row}` : ""}`));
      const data = response.database ?? { ...response, rows: [response.row] };
      cases[label] = {
        database: db,
        row: options.row,
        input: options.input,
        locale: reader === owner ? "fr" : "en",
        dateOrder: reader === owner ? null : "dmy",
        plugin: options.plugin ?? true,
        visible: options.visible ?? [target, source, tasks],
        expected: projection(data),
      };
    };
    await capture("renamed property", target, { input: "targets renamed" });
    json(await owner.delete(`${direct(target)}/properties/${rename}`));
    for (const db of [target, source, tasks]) raw(db);
    await capture("coercion and formula errors", target);
    await capture("all aggregations and relation order", source);
    await capture("sub-item and dependency twins", tasks);
    const query = json(await owner.post(`${direct(source)}/query`, { limit: 1 }));
    const complete = projection(json(await owner.get(direct(source))).database);
    expect(projection(query)).toEqual({ rows: complete.rows.slice(0, 1), related: complete.related, rollupTargets: undefined });
    json(await owner.put(`/api/pages/${x}/shares`, { userId: viewerId, role: "viewer" }));
    json(await owner.put(`/api/pages/${a}/shares`, { userId: viewerId, role: "viewer" }));
    expect((await viewer.get(direct(source))).statusCode).toBe(404);
    await capture("row-only share and redacted target database", source, { reader: viewer, row: x, visible: [] });
    json(await owner.put(`/api/pages/${preferences}/shares`, { userId: viewerId, role: "viewer" }));
    await capture("English day-first account, Sunday week start, DST and 128 rows", preferences, { reader: viewer, visible: [preferences] });
    unregister();
    await capture("plugin removed after parsing", target, { plugin: false });
    const uncached = formula(target, "Uncached plugin", 'GOLDENEVAL(prop("Number"))');
    raw(target, "targets absent");
    await capture("plugin missing before parsing", target, { plugin: false, input: "targets absent" });
    app.db.delete(databaseProperties).where(eq(databaseProperties.id, uncached)).run();

    const bytes =
      JSON.stringify(
        { clock, timeZone, weekStart: "sunday", people: { boris: "Boris", alice: "Alice" }, databases, cases },
        (_key, value: unknown) => {
          if (typeof value === "string") return aliases.get(value) ?? value;
          if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).some((key) => aliases.has(key))) {
            return Object.fromEntries(Object.entries(value).map(([key, member]) => [aliases.get(key) ?? key, member]));
          }
          return value;
        },
        2,
      ) + "\n";
    // The full output is kept as JSON so the very same values can be read by Metro.
    const out = process.env.NIBLOFT_DATABASE_GOLDEN_OUT;
    if (out) writeFileSync(out, bytes);
    else expect(bytes).toBe(readFileSync(fixture, "utf8"));
  } finally {
    unregister();
    await app.close();
    vi.useRealTimers();
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
}, 30_000);
