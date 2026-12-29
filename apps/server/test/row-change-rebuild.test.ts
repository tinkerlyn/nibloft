import type { CellValue, DatabaseProperty } from "@nibloft/shared";
import { CHANGE_SOURCES, ROW_CHANGE_KINDS, type CellChange } from "@nibloft/shared/row-events";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Client, makeApp, setupAdmin } from "./helpers.js";

/**
 * The proof that the change record misses nothing: after a thousand random changes, by every way that a person has, earlier
 * states are rebuilt from the present one and the lines since. Two things are lost on purpose: a long text, of which its
 * length is kept, and the order inside a list.
 */

let app: FastifyInstance;
let boris: Client;
let space: string;
beforeAll(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
});
afterAll(() => app.close());

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const raw = () => app.db.$client;
const lastLine = () => raw().prepare("SELECT coalesce(max(id), 0) FROM row_changes").pluck().get() as number;

interface Row {
  database: string;
  trashed: boolean;
  cells: Record<string, unknown>;
}
type State = Map<string, Row>;
/** A cell without what the record doesn't keep. Nothing, null and an empty list are the same. */
const kept = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.length ? value.map((entry) => (typeof entry === "string" ? entry : (entry as { id: string }).id)).sort() : undefined;
  if (typeof value === "string" && value.length > 1000) return { length: value.length };
  return value ?? undefined;
};
const without = (cells: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(cells)
      .map(([id, value]) => [id, kept(value)] as const)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );

/** All rows as they are stored, by whichever way they came to be so. Not the row templates. */
function present(titles: Map<string, string>): State {
  const rows = raw().prepare("SELECT id, parent_id, title, props, deleted_at FROM pages WHERE kind = 'row' AND template = 0").all() as {
    id: string;
    parent_id: string;
    title: string;
    props: string | null;
    deleted_at: number | null;
  }[];
  return new Map(
    rows.map((row) => [
      row.id,
      {
        database: row.parent_id,
        trashed: row.deleted_at !== null,
        cells: without({ ...JSON.parse(row.props ?? "{}"), [titles.get(row.parent_id)!]: row.title }),
      },
    ]),
  );
}

/** Puts back what the lines after `since` changed, newest first. What each says of "after" has to be what is there. */
function rebuild(from: State, since: number, until: number): State {
  const state: State = new Map([...from].map(([id, row]) => [id, { ...row, cells: { ...row.cells } }]));
  const lines = raw().prepare("SELECT id, kind, row_id, database_id, cells FROM row_changes WHERE id > ? AND id <= ? ORDER BY id DESC").all(since, until) as {
    id: number;
    kind: number;
    row_id: string;
    database_id: string;
    cells: string | null;
  }[];
  for (const line of lines) {
    const kind = ROW_CHANGE_KINDS[line.kind]!;
    const row = state.get(line.row_id)!;
    expect(row?.database, `line ${line.id}`).toBe(line.database_id);
    if (kind === "row.created") {
      state.delete(line.row_id);
      continue;
    }
    if (kind === "row.trashed" || kind === "row.restored") {
      expect(row.trashed).toBe(kind === "row.trashed");
      row.trashed = !row.trashed;
    }
    for (const [id, [before, after]] of Object.entries((line.cells ? JSON.parse(line.cells) : {}) as Record<string, CellChange>)) {
      if (Array.isArray(before) && Array.isArray(after)) {
        // Removed and added.
        const now = new Set((row.cells[id] ?? []) as string[]);
        for (const entry of after as string[]) expect(now.delete(entry), `line ${line.id}: ${entry} was added`).toBe(true);
        for (const entry of before as string[]) expect(now.has(entry), `line ${line.id}: ${entry} was removed`).toBe(false);
        row.cells[id] = kept([...now, ...(before as string[])]);
      } else {
        expect(row.cells[id], `line ${line.id}`).toEqual(kept(after));
        row.cells[id] = kept(before);
      }
    }
  }
  for (const row of state.values()) row.cells = without(row.cells);
  return state;
}

/** A small generator, so that a failure can be repeated. */
let seed = 20_261_230;
const chance = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
const below = (n: number) => Math.floor(chance() * n);
const oneOf = <T>(list: readonly T[]): T => list[below(list.length)]!;
const someOf = <T>(list: readonly T[], most = 3) => [...new Set(Array.from({ length: below(most + 1) }, () => oneOf(list)))];

it(
  "a thousand random changes, a column that got another type and a deleted option among them: each earlier state is rebuilt exactly",
  { timeout: 180_000 },
  async () => {
    const api = (id: string, rest = "") => `/api/databases/${id}${rest}`;
    const newDatabase = async (title: string) => ok(await boris.post("/api/databases", { workspaceId: space, title })).database;
    const [first, second] = [await newDatabase("Items"), await newDatabase("Projects")];
    const [items, projects] = [first.id as string, second.id as string];
    const titleOf = ({ properties }: { properties: DatabaseProperty[] }) => properties.find((p) => p.type === "title")!.id;
    const titles = new Map([
      [items, titleOf(first)],
      [projects, titleOf(second)],
    ]);
    const column = async (name: string, type: string, config = {}, twoWay = false, id = items): Promise<DatabaseProperty> =>
      ok(await boris.post(api(id, "/properties"), { name, type, config, twoWay })).property;
    const optionsOf = (...names: string[]) => ({ options: names.map((name) => ({ id: name.toLowerCase(), name })) });
    const columns: Record<string, DatabaseProperty | undefined> = {
      status: await column("Status", "select", optionsOf("Open", "Doing", "Closed")),
      labels: await column("Labels", "multi_select", optionsOf("Web", "Api", "Docs", "Infra")),
      note: await column("Note", "text"),
      size: await column("Size", "text"),
      points: await column("Points", "number"),
      done: await column("Done", "checkbox"),
      due: await column("Due", "date"),
      people: await column("People", "person"),
      project: await column("Project", "relation", { databaseId: projects }, true),
      others: await column("Others", "relation", { databaseId: projects }, true),
    };
    const project = columns.project!;
    const twin = project.config.twinPropertyId!;
    await column("Key", "text", {}, false, projects);
    const me = await boris.id();
    ok(await boris.post(api(items, "/templates"), { title: "Bug", values: { [columns.status!.id]: "open" } }));
    const template = raw().prepare("SELECT id FROM pages WHERE template = 1").pluck().get() as string;
    const rowsOf = (id: string, trashed = false) =>
      raw()
        .prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 AND deleted_at IS ${trashed ? "NOT" : ""} NULL ORDER BY rowid`)
        .pluck()
        .all(id) as string[];
    const roles = () =>
      Object.fromEntries((JSON.parse(ok2(items)) as DatabaseProperty[]).flatMap((p) => (p.config.role ? [[p.config.role, p.id]] : []))) as Record<
        string,
        string
      >;
    const ok2 = (id: string) =>
      JSON.stringify(
        (raw().prepare("SELECT id, type, config FROM database_properties WHERE database_id = ?").all(id) as { id: string; type: string; config: string }[]).map(
          (p) => ({ ...p, config: JSON.parse(p.config) }),
        ),
      );

    let made = 0;
    const day = () => `2026-11-${String(1 + below(28)).padStart(2, "0")}`;
    const values = (): Record<string, CellValue> => {
      const cells: [DatabaseProperty | undefined, () => unknown][] = [
        [columns.status, () => oneOf(["open", "doing", null])],
        [columns.labels, () => someOf(["web", "api", "docs"])],
        [columns.note, () => oneOf(["short", "", null, "ü👍".repeat(5), "long ".repeat(300 + below(50))])],
        [columns.size, () => oneOf(["S", "M", "L", null])],
        [columns.points, () => oneOf([0, 1, 2.5, null])],
        [columns.done, () => oneOf([true, false])],
        [columns.due, () => oneOf([{ start: day(), end: null }, null])],
        [columns.people, () => oneOf([[me], []])],
        [columns.project, () => someOf(rowsOf(projects), 1)],
        [columns.others, () => someOf(rowsOf(projects))],
      ];
      const chosen = cells.filter(([prop]) => prop && chance() < 0.3);
      return Object.fromEntries(chosen.map(([prop, value]) => [prop!.id, value() as CellValue]));
    };
    const refused = new Map<string, number>();
    const ways: Record<string, [weight: number, run: () => Promise<LightMyRequestResponse>]> = {
      edit: [40, () => boris.patch(api(items, `/rows/${oneOf(rowsOf(items))}`), { values: values() })],
      otherSide: [8, () => boris.patch(api(projects, `/rows/${oneOf(rowsOf(projects))}`), { values: { [twin]: someOf(rowsOf(items), 4) } })],
      rename: [8, () => boris.patch(`/api/pages/${oneOf([...rowsOf(items), ...rowsOf(projects)])}`, { title: `Renamed ${++made}` })],
      links: [
        14,
        () => {
          const { parent, children, blockedBy, blocks } = roles();
          const id = oneOf([parent, children, blockedBy, blocks]) ?? columns.project!.id;
          const rows = rowsOf(items);
          return boris.patch(api(items, `/rows/${oneOf(rows)}`), { values: { [id]: id === columns.project?.id ? [] : someOf(rows, id === parent ? 1 : 2) } });
        },
      ],
      add: [6, () => boris.post(api(items, "/rows"), { title: `Item ${++made}`, values: values() })],
      fromTemplate: [2, () => boris.post(api(items, "/rows"), { title: `Bug ${++made}`, templateId: template })],
      addProject: [2, () => boris.post(api(projects, "/rows"), { title: `Project ${++made}` })],
      duplicate: [4, () => boris.post(api(items, `/rows/${oneOf(rowsOf(items))}/duplicate`))],
      trash: [5, () => boris.delete(`/api/pages/${oneOf(oneOf([rowsOf(items), rowsOf(items), rowsOf(projects)]))}`)],
      trashSeveral: [2, () => boris.post(api(items, "/rows/delete"), { ids: [...new Set([oneOf(rowsOf(items)), oneOf(rowsOf(items))])] })],
      restore: [8, () => boris.post(`/api/pages/${oneOf([...rowsOf(items, true), ...rowsOf(projects, true)])}/restore`)],
      import: [
        2,
        () => {
          const name = (id: string) => raw().prepare("SELECT title FROM pages WHERE id = ?").pluck().get(id) as string;
          const lines = Array.from({ length: 4 }, () => `Imported ${++made},Doing,${name(oneOf(rowsOf(projects)))}`);
          return boris.post(api(items, "/import"), { csv: `Name,Status,Project\n${lines.join("\n")}` });
        },
      ],
      restoreVersion: [
        3,
        async () => {
          const row = oneOf(rowsOf(items));
          const { versions } = ok(await boris.get(`/api/pages/${row}/history`));
          if (versions.length) return boris.post(`/api/pages/${row}/history/${versions.at(-1).id}/restore`);
          return boris.put(`/api/pages/${row}/content`, { content: { type: "doc", content: [{ type: "paragraph" }] } });
        },
      ],
    };
    const total = Object.values(ways).reduce((sum, [weight]) => sum + weight, 0);
    const change = async () => {
      if (rowsOf(items).length < 6) return ok(await ways.add![1]());
      if (rowsOf(projects).length < 3) return ok(await ways.addProject![1]());
      let at = below(total);
      const [name, [, run]] = Object.entries(ways).find(([, [weight]]) => (at -= weight) < 0)!;
      if (name === "restore" && !rowsOf(items, true).length && !rowsOf(projects, true).length) return;
      const answer = await run();
      // A loop of sub-items, a second key: refused, and then nothing may have changed.
      if (answer.statusCode >= 400) refused.set(name, (refused.get(name) ?? 0) + 1);
      expect(answer.statusCode, `${name}: ${answer.body}`).toBeLessThan(410);
    };
    const property = (name: string) => api(items, `/properties/${columns[name]!.id}`);
    const deleteColumn = async (name: string) => {
      ok(await boris.delete(property(name)));
      columns[name] = undefined;
    };
    /** Changes of the database itself, each at its own place among the thousand. */
    const structure: Record<number, () => Promise<unknown>> = {
      60: async () => ok(await boris.put(api(items, "/structure"), { subItems: true, dependencies: true })),
      70: async () => ok(await boris.patch(api(items, `/properties/${roles().blocks}`), { config: { shiftDependents: true } })),
      150: () => column("Ref", "unique_id"),
      250: async () => ok(await boris.patch(property("size"), { type: "select" })),
      350: async () => ok(await boris.patch(property("status"), { config: optionsOf("Doing", "Closed") })),
      420: async () => ok(await boris.patch(property("status"), { config: optionsOf("Open", "Doing", "Closed") })),
      450: async () => ok(await boris.patch(property("labels"), { type: "text" })),
      451: async () => ((columns.labels = undefined), undefined),
      550: async () => ok(await boris.put(api(items, `/properties/${project.id}/meaning`), { single: true, keep: "first" })),
      600: async () => ok(await boris.patch(property("points"), { type: "text" })),
      601: async () => ((columns.points = undefined), undefined),
      700: async () => ok(await boris.put(api(items, "/structure"), { dependencies: false })),
      750: () => deleteColumn("people"),
      800: () => deleteColumn("others"),
      850: async () => ok(await boris.put(api(items, "/structure"), { subItems: false })),
    };

    for (let i = 0; i < 4; i++) ok(await boris.post(api(projects, "/rows"), { title: `Project ${++made}` }));
    for (let i = 0; i < 20; i++) ok(await boris.post(api(items, "/rows"), { title: `Item ${++made}`, values: values() }));

    const states: { at: number; line: number; state: State }[] = [];
    for (let at = 0; at < 1000; at++) {
      if (at % 50 === 0 || at in structure || at - 1 in structure) states.push({ at, line: lastLine(), state: present(titles) });
      await (structure[at] ?? change)();
    }
    await app.automations.idle();

    // From the present to each of them, one after the other: the whole way back.
    let [state, line] = [present(titles), lastLine()];
    for (const earlier of states.reverse()) {
      state = rebuild(state, earlier.line, line);
      line = earlier.line;
      const plain = (rows: State) => Object.fromEntries([...rows].sort(([a], [b]) => (a < b ? -1 : 1)));
      expect(plain(state), `before change ${earlier.at}`).toEqual(plain(earlier.state));
    }

    // The thousand did what they should: every kind of line there is, and by all the ways above.
    const seen = raw().prepare("SELECT kind, source, count(*) AS n FROM row_changes GROUP BY kind, source").all() as {
      kind: number;
      source: number;
      n: number;
    }[];
    const ofSource = (source: string) => seen.filter((group) => CHANGE_SOURCES[group.source] === source).map((group) => ROW_CHANGE_KINDS[group.kind]);
    expect(new Set(seen.map((group) => CHANGE_SOURCES[group.source]))).toEqual(new Set(["web", "copy", "import", "other_side", "column", "date_shift"]));
    expect(new Set(ofSource("web"))).toEqual(new Set(["row.created", "row.changed", "row.trashed", "row.restored"]));
    expect(seen.reduce((sum, group) => sum + group.n, 0)).toBeGreaterThan(1000);
    expect([...refused.values()].reduce((sum, n) => sum + n, 0)).toBeLessThan(150);
  },
);
vi.setConfig({ hookTimeout: 60_000 });
