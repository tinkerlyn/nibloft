import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  applyView,
  BLOCKED_FILTER_ID,
  groupRows,
  openBlockers,
  roleOfRow,
  THIS_PAGE,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type MobileDatabaseFrame,
  type PageRole,
  type SelectOption,
  type ViewConfig,
  mobileRowActivitySchema,
} from "@nibloft/shared";
import type { ActivityPage } from "@nibloft/shared/activity";
import { arrangePage } from "@nibloft/shared/page-arrangement";
import { eq } from "drizzle-orm";
import fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listActivity } from "../src/activity.js";
import { timeOrderedId } from "../src/audit.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { listProperties } from "../src/databases.js";
import { pages } from "../src/db/schema.js";
import { exportPagesZip } from "../src/export.js";
import { computingOutside } from "../src/formula-turns.js";
import { linkWrites } from "../src/link-writes.js";
import { getPageMeta } from "../src/pages.js";
import { getPageRole } from "../src/permissions.js";
import { told } from "./activity-text.js";
import { Client, makeApp, usePartialDatabases } from "./helpers.js";
import { collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { unzip } from "./unzip.js";
import { makeLeakTracker, searched, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { accounts, aside, closed, matrix, type Account } from "./project-leaks-matrix.js";

const registered = vi.hoisted(() => new Set<string>());
vi.mock("fastify", async (importOriginal) => {
  const original = await importOriginal<typeof import("fastify")>();
  return {
    ...original,
    default: (options: Parameters<typeof original.default>[0]) => {
      const app = original.default(options);
      app.addHook("onRoute", ({ method, url }) => {
        for (const one of [method].flat()) if (one !== "HEAD" && one !== "OPTIONS") registered.add(`${one} ${url.replace(/(?<=.)\/$/, "")}`);
      });
      return app;
    },
  };
});

let app: FastifyInstance;
let tracker: LeakTracker;

beforeAll(async () => {
  app = await makeApp();
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  ok(await tracker.client.O.put("/api/admin/settings", { pageTypes: { file: true } }));
});
afterAll(() => app.close());

/** With a part of a database and no role on it or its space. */
const partial = ["G", "E", "V", "S", "H"] as const;
const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
/** Without the text of formulas: a device works them out itself, and still gets it (C28.8). */
const withoutTexts = (properties: DatabaseProperty[]) => properties.map(({ config: { expression: _expression, ...config }, ...property }) => ({ ...property, config }));
const byName = (properties: DatabaseProperty[], name: string) => properties.find((property) => property.name === name);
const optionsOf = (properties: DatabaseProperty[], id: string) => properties.find((property) => property.id === id)?.config.options as SelectOption[];

describe("the accounts", () => {
  // The rights every line starts from: on the project, an item in it with a subpage, one shared alone, one elsewhere.
  const expected: Record<Account, (PageRole | null)[]> = {
    G: [null, "commenter", "commenter", "commenter", "commenter", null, null, null, "viewer"],
    E: [null, "editor", "editor", "editor", "editor", null, null, null, "viewer"],
    V: [null, "viewer", "viewer", "viewer", "viewer", null, null, null, "viewer"],
    S: [null, null, null, null, "editor", null, null, null, null],
    T: ["viewer", "editor", "editor", "editor", "editor", "viewer", "viewer", "viewer", "viewer"],
    H: [null, "editor", "editor", "editor", "editor", null, null, null, "viewer"],
    O: ["full", "full", "full", "full", "full", "full", "full", "full", "full"],
  };
  it.each(Object.entries(accounts))("%s: %s", (account) => {
    const roles = (["items", "a", "inA", "below", "alone", "inB", "none", "two", "template"] as const).map((name) =>
      getPageRole(app.db, tracker.ids[account as Account], tracker.page[name]),
    );
    expect(roles).toEqual(expected[account as Account]);
  });
});

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};
describe("the matrix", () => {
  for (const { place, pending } of matrix) if (pending) it.todo(`${place} (pending ${pending})`);
  it("has a test for every other line", () => {
    expect([...tested].sort()).toEqual(matrix.flatMap(({ place, pending, suite }) => (pending || suite ? [] : [place])).sort());
  });
});

/** The lines of the matrix that no longer wait for a package. Each is asked with access to a part switched off, as it is now, and on. */
describe.each([
  ["off", false],
  ["on", true],
] as const)("access to a part switched %s", (_, on) => {
  beforeAll(() => usePartialDatabases(on));

  /** Rows to choose from, in the browser and on the device, which must find the same. */
  const rowsToChoose = async (account: Account, id: string, q = "") => {
    const answer = await searched(tracker, account).get(`/api/databases/${id}/rows/search?${new URLSearchParams({ q })}`);
    const device = await app.inject({
      method: "GET",
      url: `/api/mobile/v1/database/rows?${new URLSearchParams({ databaseId: id, q })}`,
      headers: await tracker.device(account),
    });
    withoutTrace(tracker, `${JSON.stringify(device.headers)}\n${device.body}`, `${account}: the device's rows`);
    expect([device.statusCode, device.body], `${account}: the device's rows`).toEqual([answer.statusCode, answer.body]);
    return answer;
  };

  describe(line("Page of the item, and its subpages"), () => {
    const pageOf = (account: Account, id: string) => searched(tracker, account).get(`/api/pages/${id}`);

    it("opens for an item of the project, and is unknown for any other", async () => {
      const { page } = tracker;
      const unknown = (await pageOf("G", randomUUID())).body;
      for (const account of ["G", "E", "V", "H"] as const) {
        for (const id of [page.inA, page.below, page.plain, page.moved]) expect(ok(await pageOf(account, id)).page.id).toBe(id);
        for (const id of [page.inB, page.belowB, page.none, page.two]) {
          const answer = await pageOf(account, id);
          expect([answer.statusCode, answer.body], account).toEqual([404, unknown]);
        }
      }
      for (const id of [page.inA, page.below, page.inB, page.a]) expect((await pageOf("S", id)).body).toBe(unknown);
      expect(ok(await pageOf("S", page.alone)).page.id).toBe(page.alone);
    });

    it("is written by those who may, and a refusal says no more than of a page that doesn't exist", async () => {
      const { page } = tracker;
      const requests = (id: string): [string, string, unknown?][] => [
        ["PATCH", `/api/pages/${id}`, { icon: "🐛" }],
        ["POST", `/api/pages/${id}/visit`],
        ["POST", `/api/pages/${id}/duplicate`],
        ["POST", `/api/pages/${id}/move`, { parentId: null, position: 0 }],
        ["POST", `/api/pages/${id}/restore`],
        ["DELETE", `/api/pages/${id}`],
        ["DELETE", `/api/pages/${id}/permanent`],
        ["POST", "/api/pages", { parentId: id, title: "New", workspaceId: tracker.workspaceId }],
      ];
      const filePart = '--x\r\ncontent-disposition: form-data; name="file"; filename="a.pdf"\r\ncontent-type: application/pdf\r\n\r\n%PDF-1.4\r\n--x--\r\n';
      const ask = async (account: Account, id: string) => {
        const answers: unknown[] = [];
        for (const [method, url, body] of requests(id)) {
          const { statusCode, body: said } = await searched(tracker, account).request(method, url, body);
          answers.push([statusCode, said]);
        }
        const field = (name: string, value: string) => `--x\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}`;
        const form = [field("workspaceId", tracker.workspaceId), field("parentId", id), filePart].join("\r\n");
        const headers = { "content-type": "multipart/form-data; boundary=x", "idempotency-key": randomUUID() };
        const file = await searched(tracker, account).request("POST", "/api/file-pages", form, headers);
        return [...answers, [file.statusCode, file.body]];
      };
      const unknown = await ask("G", randomUUID());
      expect(unknown).toEqual(Array(9).fill([404, expect.any(String)]));
      for (const account of partial) for (const id of [page.inB, page.belowB, page.none]) expect(await ask(account, id), account).toEqual(unknown);
      for (const [account, status] of Object.entries({ G: 404, V: 404, E: 200, H: 200 }))
        expect((await searched(tracker, account as Account).patch(`/api/pages/${page.below}`, { icon: "🐛" })).statusCode, account).toBe(status);
    });

    it("is unknown as soon as the item leaves the project", async () => {
      const { page, column, client } = tracker;
      const move = async (project: string) =>
        ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inA}`, { values: { [column.project]: [project] } }));
      await move(page.b);
      try {
        for (const account of ["G", "E", "V", "H"] as const)
          for (const id of [page.inA, page.below]) expect((await client[account].get(`/api/pages/${id}`)).statusCode, account).toBe(404);
      } finally {
        await move(page.a);
      }
      expect((await pageOf("V", page.below)).statusCode).toBe(200);
    });

    /** Each way access can end. */
    const ends: Record<string, () => [sql: string, ...ids: string[]]> = {
      "their share is taken back": () => ["DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?", tracker.page.a, tracker.ids.V],
      "access no longer follows the column": () => ["DELETE FROM access_columns"],
      "the column is deleted": () => ["DELETE FROM database_properties WHERE id = ?", tracker.column.project],
      "the project is in the trash": () => ["UPDATE pages SET deleted_at = 1 WHERE id = ?", tracker.page.a],
      "the project is deleted for good": () => ["DELETE FROM pages WHERE id = ?", tracker.page.a],
      "the tracker is in the trash": () => ["UPDATE pages SET deleted_at = 1 WHERE id = ?", tracker.page.items],
    };
    it.each(Object.keys(ends))("is unknown when %s, and there again if that is undone", async (name) => {
      const { page } = tracker;
      const read = async () => [
        (await pageOf("V", page.inA)).statusCode,
        (await pageOf("V", page.below)).statusCode,
        (await tracker.rowOf("V", page.inA)).statusCode,
      ];
      expect(await read()).toEqual([200, 200, 200]);
      const [sql, ...ids] = ends[name]!();
      app.db.$client.exec("BEGIN");
      try {
        app.db.$client.prepare(sql).run(...ids);
        expect(await read()).toEqual([404, 404, 404]);
      } finally {
        app.db.$client.exec("ROLLBACK");
      }
      expect(await read()).toEqual([200, 200, 200]);
    });
  });

  describe(line("The same for S, and for a row shared alone elsewhere"), () => {
    it("the database is unknown to somebody with one of its rows", async () => {
      const { page, client } = tracker;
      const unknown = await client.S.get(`/api/databases/${randomUUID()}`);
      for (const [account, id] of [
        ["S", page.items],
        ["S", page.notes],
        ["E", page.notes],
      ] as const) {
        const answer = await searched(tracker, account).get(`/api/databases/${id}`);
        expect([answer.statusCode, answer.body]).toEqual([404, unknown.body]);
      }
      expect(ok(await tracker.rowOf("E", page.elsewhere, page.notes)).row.title).toBe("Note shared alone");
      const other = await tracker.rowOf("E", page.notShared, page.notes);
      expect([other.statusCode, other.body]).toEqual([404, unknown.body]);
    });
  });

  describe(line("A single row for S: conditions, prefixes, layout, options"), () => {
    const rowFor = async (account: Account, id: string) => {
      const answer = await searched(tracker, account).get(`/api/databases/${tracker.page.items}/rows/${id}`);
      return ok(answer) as Pick<DatabaseData, "properties" | "related" | "rollupTargets" | "people"> & { row: DatabaseData["rows"][number]; role: PageRole };
    };

    it("offers what the person may choose there, says what the row uses, and names no project they can't read", async () => {
      const { column, page } = tracker;
      const { properties, row, role } = await rowFor("S", page.alone);
      expect([role, row.values[column.area]]).toEqual(["editor", "used"]);
      expect(properties.map(({ position }) => position)).toEqual(properties.map((_, at) => at));
      // They can't read project A: its options are there to choose, without a word on why. `used` is no longer offered, and stays readable.
      expect(optionsOf(properties, column.area)).toEqual([
        { id: "everywhere", name: "Offered everywhere", color: "gray" },
        { id: "of-a", name: "Offered in A", color: "gray" },
        { id: "used", name: "Used in A", color: "gray" },
      ]);
      expect(properties.find(({ id }) => id === column.id)?.config).toEqual({
        numberBy: { relationPropertyId: column.project, keyPropertyId: expect.any(String) },
      });
      expect(JSON.stringify(properties)).not.toContain(page.a);
      // Whoever reads the project gets to know what an option is offered for.
      const forE = optionsOf((await rowFor("E", page.inA)).properties, column.area);
      expect(forE[1]).toEqual({ id: "of-a", name: "Offered in A", color: "gray", when: { propertyId: column.project, isAnyOf: [page.a] } });
    });

    it("sends those who only read it the options the row uses", async () => {
      const { column, page } = tracker;
      for (const account of ["G", "V"] as const) {
        const { properties } = await rowFor(account, page.inA);
        expect(optionsOf(properties, column.area)).toEqual([{ id: "used", name: "Used in A", color: "gray" }]);
        expect(optionsOf(properties, column.labels)).toEqual([]);
      }
    });

    it("leaves out the column of another project, except where the row has something in it", async () => {
      const { column, page, client } = tracker;
      expect((await rowFor("S", page.alone)).properties.map(({ id }) => id)).not.toContain(column.ofB);
      const write = (value: string | null) => client.O.patch(`/api/databases/${page.items}/rows/${page.alone}`, { values: { [column.ofB]: value } });
      ok(await write("Left over"));
      try {
        const { properties, row } = ok(await tracker.rowOf("S", page.alone));
        expect(byName(properties, `${SECRET} column of B`)?.id).toBe(column.ofB);
        expect(row.values[column.ofB]).toBe("Left over");
      } finally {
        ok(await write(null));
      }
    });

    it("has an empty column that is meant for the item, to fill in and to clear", async () => {
      const { column, page, document, client } = tracker;
      const url = `/api/databases/${page.items}/presentation`;
      const save = async (next: unknown) => ok(await client.O.put(url, { baseVersion: ok(await client.O.get(url)).version, document: next }));
      // The item is of A, which S can't read.
      await save({ ...document, properties: { ...document.properties, [column.estimate]: { propertyId: column.project, isAnyOf: [page.a] } } });
      try {
        for (const value of [null, 8, null, 5]) {
          ok(await searched(tracker, "S").patch(`/api/databases/${page.items}/rows/${page.alone}`, { values: { [column.estimate]: value } }));
          const { properties, row } = await rowFor("S", page.alone);
          expect(properties.map(({ id }) => id)).toContain(column.estimate);
          expect(row.values[column.estimate] ?? null).toBe(value);
          const { frames } = await collect(deviceDatabase(app, await tracker.device("S")), { databaseId: page.items, rowId: page.alone });
          const schema = frames.get("schema");
          expect(schema?.type === "schema" && withoutTexts(schema.properties)).toEqual(withoutTexts(properties));
          // Nothing says what it is meant for.
          const shown = ok(await searched(tracker, "S").get(`${url}?row=${page.alone}`));
          for (const said of [properties, shown, [...frames.values()]]) expect(JSON.stringify(said)).not.toContain(page.a);
        }
      } finally {
        await save(document);
      }
    });

    it("gives the layout of that row", async () => {
      const { column, page, document } = tracker;
      const url = `/api/databases/${page.items}/presentation`;
      const seen = ok(await searched(tracker, "E").get(`${url}?row=${page.inA}`));
      const general = document.layouts[1]!;
      expect(seen).toEqual({
        version: null,
        document: {
          format: 1,
          layouts: [
            {
              ...general,
              tabs: [
                {
                  ...general.tabs[0]!,
                  main: [{ ...general.tabs[0]!.main[0]!, items: [{ propertyId: column.area, show: "always" }] }, general.tabs[0]!.main[1]!],
                },
              ],
            },
          ],
          properties: { [column.estimate]: { propertyId: column.project, isAnyOf: [page.a] } },
        },
      });
      // S can't read A either: nothing of the condition is left.
      expect(ok(await searched(tracker, "S").get(`${url}?row=${page.alone}`)).document.properties).toEqual({});
      expect((await searched(tracker, "S").get(`${url}?row=${page.inA}`)).statusCode).toBe(404);
      expect((await searched(tracker, "S").get(url)).statusCode).toBe(404);
    });

    it("arranges the page from what they get alone, and lets nobody with a part arrange it", async () => {
      const { column, page } = tracker;
      for (const [account, id] of [
        ["S", page.alone],
        ["E", page.inA],
        ["G", page.inA],
      ] as const) {
        const { row, properties } = await rowFor(account, id);
        const { document } = ok(await searched(tracker, account).get(`/api/databases/${page.items}/presentation?row=${id}`));
        const saved = await searched(tracker, account).put(`/api/databases/${page.items}/presentation`, { baseVersion: 0, document });
        expect(saved.statusCode).toBe(404);
        const { sections, hidden } = arrangePage({ document, properties, values: row.values });
        // The line "n hidden properties" counts no column they don't know of.
        for (const { propertyId } of hidden) expect(properties.map((property) => property.id)).toContain(propertyId);
        expect(sections[0]!.propertyIds).toEqual([column.area]);
        expect(JSON.stringify([sections, hidden])).not.toContain(column.ofB);
      }
    });

    it("refuses what isn't offered like something that doesn't exist", async () => {
      const { column, page, client } = tracker;
      const change = async (id: string, value: unknown) => client.S.patch(`/api/databases/${page.items}/rows/${page.alone}`, { values: { [id]: value } });
      const refused = async (id: string, value: unknown, unknown: [string, unknown]) => {
        const [hidden, invented] = [await change(id, value), await change(...unknown)];
        expect(hidden.statusCode).toBeGreaterThanOrEqual(400);
        // The refusal may repeat what was sent, and says nothing more.
        const plain = (answer: LightMyRequestResponse, ...said: unknown[]) =>
          said.reduce<string>((text, one) => text.replaceAll(String(one), "…"), answer.body);
        expect([hidden.statusCode, plain(hidden, id, value)]).toEqual([invented.statusCode, plain(invented, ...unknown)]);
      };
      await refused(column.area, "of-b", [column.area, "of-x"]);
      await refused(column.area, `${SECRET} option of B`, [column.area, `${SECRET} option of X`]);
      await refused(column.labels, ["label-b"], [column.labels, ["label-x"]]);
      await refused(column.ofB, "text", [randomUUID(), "text"]);
      ok(await change(column.area, "of-a"));
      // The one it had is no longer offered to anybody: it isn't among those sent any more.
      const { properties } = await rowFor("S", page.alone);
      expect(optionsOf(properties, column.area).map(({ id }) => id)).toEqual(["everywhere", "of-a"]);
      await refused(column.area, "used", [column.area, "of-x"]);
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.alone}`, { values: { [column.area]: "used" } }));
    });

    it("lets nobody with a part save the options they were sent, which are not all there are", async () => {
      const { column, page, client } = tracker;
      const stored = () => app.db.$client.prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(column.area);
      const before = stored();
      for (const [account, id] of [
        ["S", page.alone],
        ["E", page.inA],
      ] as const) {
        const options = optionsOf((await rowFor(account, id)).properties, column.area);
        const answer = await client[account].patch(`/api/databases/${page.items}/properties/${column.area}`, { config: { options } });
        const unknown = await client[account].patch(`/api/databases/${randomUUID()}/properties/${column.area}`, { config: { options } });
        expect([answer.statusCode, answer.body], account).toEqual([404, unknown.body]);
      }
      expect(stored()).toBe(before);
    });

    it("gives the answer to a change the same way", async () => {
      const { column, page } = tracker;
      for (const [account, id] of [
        ["S", page.alone],
        ["E", page.inA],
      ] as const)
        ok(await searched(tracker, account).patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.estimate]: 5 } }));
    });

    it("gives the iPad, an export and an assistant the same part", async () => {
      const { column, page } = tracker;
      for (const [account, id] of [
        ["S", page.alone],
        ["E", page.inA],
        ["G", page.inA],
      ] as const) {
        const { properties, row } = await rowFor(account, id);
        const read = deviceDatabase(app, await tracker.device(account));
        const selector = { databaseId: page.items, rowId: id };
        const { frames, page: last } = await collect(read, selector);
        // The proofs for columns name them all: none, also when asked for.
        for (const answer of [last, responsePage(await read("changes", { ...selector, propertyRevisions: "1" }, last.cursor))])
          expect(answer).not.toHaveProperty("propertyRevisions");
        withoutTrace(tracker, JSON.stringify([...frames.values()]), `${account}: device`);
        const schema = frames.get("schema");
        expect(schema?.type === "schema" && withoutTexts(schema.properties)).toEqual(withoutTexts(properties));
        const sent = frames.get(JSON.stringify(["row", id]));
        if (sent?.type !== "row") throw new Error("no row");
        for (const [name, { value }] of Object.entries(sent.computed)) expect(value, name).toEqual(row.values[name]);
        expect(ok(await searched(tracker, account).get(`/api/databases/${page.items}/presentation?row=${id}`)).document).toEqual(
          (frames.get("presentation") as { document: unknown }).document,
        );
        expect(sent.row.values[column.area]).toBe("used");
        const file = await searched(tracker, account).get(`/api/pages/${id}/export?format=markdown`);
        expect(file.statusCode, file.body).toBe(200);
        // Guests have no tokens.
        if (account === "G") continue;
        const told = await tracker.assistant(account, "read_page", { pageId: id });
        withoutTrace(tracker, told.body, `${account}: assistant`);
        expect(told.body).toContain("Used in A");
      }
    });

    it("gives the iPad the same frame whether or not the item is linked to hidden ones", async () => {
      const { column, page } = tracker;
      const { project, sprint, parent, children, blockedBy } = column;
      // Not the project: it gives E and G the item, and its key is the item's own (`A-3`).
      const relations = [sprint, parent, children, blockedBy];
      const whole = ok(await tracker.rowOf("O", page.inA)).row.values as Record<string, string[] | null>;
      const write = async (id: string, values: Record<string, unknown>) =>
        ok(await tracker.client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values }));
      const readers = [
        ["E", page.inA],
        ["G", page.inA],
        ["S", page.alone],
      ] as const;
      const alone = ok(await tracker.rowOf("O", page.alone)).row.values as Record<string, string[] | null>;
      // Devices of their own: each may ask for 24 copies a minute.
      const devices = new Map<Account, Record<string, string>>();
      for (const [account] of readers) devices.set(account, bearer((await signInDevice(new Client(app), tracker.client[account])).access_token));
      const frames = async () => {
        const sent = [];
        for (const [account, id] of readers) {
          const selector = { databaseId: page.items, rowId: id };
          const { frames } = await collect(deviceDatabase(app, devices.get(account)!), selector);
          const { row, computed, ...rest } = frames.get(JSON.stringify(["row", id])) as Extract<MobileDatabaseFrame, { type: "row" }>;
          for (const relation of [project, ...relations]) {
            // Its own value and nothing else. One with hidden links alone is left out, as an empty one is.
            expect(computed).not.toHaveProperty(relation);
            expect(row.values[relation] ?? "left out").not.toEqual([]);
          }
          expect(row.values).not.toHaveProperty(sprint);
          expect(row.values).not.toHaveProperty(parent);
          const { updatedAt: _, ...shown } = row;
          sent.push(JSON.stringify({ row: shown, computed, ...rest }));
        }
        return sent;
      };
      const before = await frames();
      const readable = async (account: Account, id: string) => {
        const { values } = ok(await tracker.rowOf(account, id)).row;
        return Object.fromEntries(relations.map((relation) => [relation, values[relation]]));
      };
      const without = [await readable("E", page.inA), await readable("S", page.alone)];
      try {
        await write(page.inA, without[0]!);
        await write(page.alone, without[1]!);
        expect(ok(await tracker.rowOf("O", page.inA)).row.values[sprint]).toBeNull();
        expect(await frames()).toEqual(before);
      } finally {
        for (const [id, values] of [
          [page.inA, whole],
          [page.alone, alone],
        ] as const)
          await write(id, Object.fromEntries(relations.map((relation) => [relation, values[relation]])));
      }
      expect(await frames()).toEqual(before);
    });

    it("doesn't name the column of another project as what a rollup shows", async () => {
      const { column, page } = tracker;
      const target = (properties: DatabaseProperty[], id: string) => properties.find((property) => property.id === id)!.config.targetPropertyId;
      expect(target(ok(await tracker.rowOf("O", page.inA)).properties, column.ofBlockers)).toBe(column.ofB);
      for (const [account, id, readable] of [
        ["S", page.alone, 0],
        ["E", page.inA, 1],
      ] as const) {
        const { properties, row, rollupTargets } = await rowFor(account, id);
        const { config } = properties.find((property) => property.id === column.ofBlockers)!;
        expect(config).toEqual({ relationPropertyId: column.blockedBy, rollupFunction: "count_all" });
        expect(rollupTargets[column.ofBlockers]).toBeNull();
        // The result is there all the same. The iPad can't work it out from that, and is told to show it.
        const value = on ? { kind: "count", value: readable } : null;
        expect(row.values[column.ofBlockers]).toEqual(value);
        const { frames } = await collect(deviceDatabase(app, await tracker.device(account)), { databaseId: page.items, rowId: id });
        const sent = frames.get(JSON.stringify(["row", id]));
        expect(sent?.type === "row" && sent.computed[column.ofBlockers]).toEqual(on ? { value, partial: "different-result" } : undefined);
        // One they get is named.
        expect(target(properties, column.effort)).toBe(column.estimate);
      }
      // A blocker of A that has something in it: the column comes as the target, so it is named.
      const write = (value: string | null) => tracker.client.O.patch(`/api/databases/${page.items}/rows/${page.plain}`, { values: { [column.ofB]: value } });
      ok(await write("Left over"));
      try {
        const { properties, rollupTargets } = ok(await tracker.rowOf("E", page.inA));
        expect(rollupTargets[column.ofBlockers]?.id).toBe(on ? column.ofB : undefined);
        expect(target(properties, column.ofBlockers)).toBe(on ? column.ofB : undefined);
      } finally {
        ok(await write(null));
      }
    });

    it("moves with the row: from B's options to those of A", async () => {
      const { column, page } = tracker;
      const { properties, row } = ok(await tracker.rowOf("E", page.moved)) as { properties: DatabaseProperty[]; row: DatabaseData["rows"][number] };
      // It still has an option of B, whose name is now part of an item of A. What it was offered for isn't.
      expect(row.values[column.area]).toBe("of-b");
      const options = optionsOf(properties, column.area);
      expect(options.map(({ id }) => id)).toEqual(["everywhere", "of-a", "of-b"]);
      expect(options[2]).not.toHaveProperty("when");
      expect(JSON.stringify(properties)).not.toContain(page.b);
    });

    it("tells an open window that the layout changed only when their part of it did", async () => {
      const { page, document, client } = tracker;
      const stream = tracker.stream("S");
      const url = `/api/databases/${page.items}/presentation`;
      const save = async (next: unknown) => ok(await client.O.put(url, { baseVersion: ok(await client.O.get(url)).version, document: next }));
      const [ofB, general] = document.layouts;
      await save({ ...document, layouts: [{ ...ofB!, name: `${SECRET} layout, renamed` }, general!] });
      expect(stream.heard()).toEqual([]);
      await save({ ...document, layouts: [ofB!, { ...general!, name: "Renamed" }] });
      const heard = stream.heard();
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain(page.alone);
      withoutTrace(tracker, heard[0]!, "live");
      await save(document);
      stream.connection.disconnect();
    });
  });

  describe(line("What options are offered for, for those who read every item and not every project"), () => {
    const T = "T";
    beforeAll(() => {
      tracker.unshare(T, tracker.page.projects);
      tracker.unshare(T, tracker.page.items);
      tracker.share(T, tracker.page.items, "editor");
    });
    afterAll(() => {
      tracker.unshare(T, tracker.page.items);
      for (const id of [tracker.page.items, tracker.page.projects]) tracker.share(T, id, "viewer");
    });
    const inA = () => ({ propertyId: tracker.column.project, isAnyOf: [tracker.page.a] });

    it("names readable projects alone, on the web and on a device", async () => {
      const { page, column, client } = tracker;
      const at = `/api/databases/${page.items}`;
      const { database } = ok(await client.T.get(at));
      const { frames } = await collect(deviceDatabase(app, await tracker.device(T)), { databaseId: page.items });
      const schema = [...frames.values()].flatMap((frame) => (frame.type === "schema" ? frame.properties : []));
      for (const answer of [database.properties, ok(await client.T.get(`${at}/properties`)).properties, schema]) {
        const options = optionsOf(answer, column.area);
        // Items they read use the others. Switched off, one project alone opens nothing of the projects.
        const ofA = on ? [["of-a", inA()]] : [];
        expect(options.map(({ id, when }) => [id, when])).toEqual([["everywhere", undefined], ...ofA, ["of-b", undefined], ["used", undefined]]);
      }
    });

    it("keeps what they weren't told when they save the options", async () => {
      const { page, column, client } = tracker;
      const at = `/api/databases/${page.items}/properties`;
      const stored = () =>
        optionsOf(
          app.db.$client
            .prepare("SELECT id, json(config) AS config FROM database_properties")
            .all()
            .map((one) => ({ ...(one as DatabaseProperty), config: JSON.parse((one as { config: string }).config) })),
          column.area,
        );
      const before = stored();
      const options = optionsOf(ok(await client.T.get(at)).properties, column.area);
      ok(await client.T.patch(`${at}/${column.area}`, { config: { options: options.filter(({ id }) => id !== "used") } }));
      expect(
        stored()
          .map(({ id, when }) => [id, when])
          .sort(),
      ).toEqual(before.map(({ id, when }) => [id, when]).sort());
      ok(await client.O.patch(`${at}/${column.area}`, { config: { options: before } }));
    });
  });

  describe(line("Rollup, formula, progress, whether an item is blocked"), () => {
    it("counts and adds up the readable rows alone", async () => {
      const { column, page } = tracker;
      const cells = async (account: Account) => {
        const { row, related } = ok(await tracker.rowOf(account, page.inA));
        const { project, sprint, parent, children, blockedBy, blockers, effort, areas, names, text, progress } = column;
        const of = (id: string) => row.values[id];
        const result = (id: string) => (of(id) as { value?: unknown } | null)?.value ?? (of(id) as { values?: unknown } | null)?.values ?? null;
        return {
          links: [project, sprint, parent, children, blockedBy].map(of),
          computed: [blockers, effort, names, areas, text, progress].map(result),
          titles: Object.values(related as DatabaseData["related"])
            .map(({ title }) => title)
            .sort(),
        };
      };
      const whole = await cells("O");
      expect(whole.links).toEqual([[page.a], [page.sprint], [page.none], [page.inB, page.plain], [page.plain, page.inB, page.two]]);
      expect(whole.computed).toEqual([
        3,
        1103,
        ["Plain item", `${SECRET} item of B`, `${SECRET} item in two projects`],
        ["used", "of-b"],
        expect.stringMatching(/^3: /),
        1003,
      ]);
      for (const account of ["G", "E", "V", "H"] as const) {
        const part = await cells(account);
        if (on) {
          expect(part.links, account).toEqual([[page.a], null, null, [page.plain], [page.plain]]);
          expect(part.computed, account).toEqual([1, 3, ["Plain item"], ["used"], "1: Plain item", 3]);
          expect(part.titles, account).toEqual(["Plain item", "Project A"]);
        } else {
          // They have no part of a database yet, so nothing of related rows, as before.
          expect(part, account).toEqual({ links: [null, null, null, null, null], computed: [null, null, null, null, "0: ", null], titles: [] });
        }
      }
    });
  });

  describe(line("Rollup, formula, progress, whether an item is blocked"), () => {
    it("a hidden blocker blocks nothing", async () => {
      const { page } = tracker;
      const items = ["inA", "alone", "plain", "moved", "inB", "none", "two"] as const;
      // Nothing is done, so whatever is named as a blocker and can be read holds up the item.
      const blockedIn = async (account: Account) => {
        const rows: DatabaseRow[] = [];
        let properties: DatabaseProperty[] = [];
        for (const name of items) {
          const answer = await tracker.rowOf(account, page[name]);
          if (answer.statusCode !== 200) continue;
          rows.push(answer.json().row);
          properties = answer.json().properties;
        }
        const done = { id: "done", type: "checkbox", name: "Done", config: {}, position: 99 } as DatabaseProperty;
        return Object.fromEntries([...openBlockers([...properties, done], rows)].map(([id, open]) => [id, open.map((row) => row.id).sort()]));
      };
      const all = [page.plain, page.inB, page.two].sort();
      expect(await blockedIn("O")).toMatchObject({ [page.inA]: all, [page.alone]: all, [page.none]: [page.alone] });
      for (const account of ["G", "E", "V", "H"] as const)
        expect(await blockedIn(account), account).toEqual(on ? { [page.inA]: [page.plain], [page.alone]: [page.plain] } : {});
      expect(await blockedIn("S")).toEqual({});
    });
  });

  describe(line("Columns of related databases"), () => {
    it("have the options of the readable rows, and none of the others", async () => {
      const { column, page } = tracker;
      for (const account of ["G", "E", "V", "H"] as const) {
        const { rollupTargets } = ok(await searched(tracker, account).get(`/api/databases/${page.items}/rows/${page.inA}`));
        const target = rollupTargets[column.areas] as DatabaseProperty | null;
        if (on) expect(target?.config.options, account).toEqual([{ id: "used", name: "Used in A", color: "gray" }]);
        else expect(target, account).toBeNull();
      }
      // The whole for whoever has the whole.
      const { rollupTargets } = ok(await tracker.rowOf("T", page.inA));
      expect(rollupTargets[column.areas].config.options).toHaveLength(4);
    });

    it("are cut down in a database that links to the tracker too, for those who read all of that one", async () => {
      const { page, column } = tracker;
      for (const account of ["G", "E"] as const) {
        const { properties, rows, related, rollupTargets } = ok(await searched(tracker, account).get(`/api/databases/${page.reports}`))
          .database as DatabaseData;
        const cell = (row: number, name: string) => rows[row]!.values[byName(properties, name)!.id] ?? null;
        const about = rows.findIndex(({ id }) => id === page.report);
        expect([cell(about, "Items"), cell(about, "Effort")]).toEqual(on ? [[page.plain], { kind: "number", value: 3 }] : [null, null]);
        // Linked to nothing they can read: like a report about nothing at all.
        expect([cell(1 - about, "Items"), cell(1 - about, "Effort")]).toEqual([null, on ? { kind: "number", value: 0 } : null]);
        expect(Object.keys(related)).toEqual(on ? [page.plain] : []);
        const areas = rollupTargets[byName(properties, "Areas")!.id];
        expect(areas).toEqual(on ? expect.objectContaining({ id: column.area }) : null);
        expect(areas?.config.options ?? []).toEqual(on ? [{ id: "used", name: "Used in A", color: "gray" }] : []);
      }
    });
  });

  describe(line("Old keys of an item that came from B"), () => {
    it("are in no answer about it", async () => {
      const { page, column } = tracker;
      const old = app.db.$client.prepare("SELECT key FROM item_keys WHERE property_id = ? AND page_id = ? AND current = 0").pluck();
      expect(old.all(column.id, page.moved)).toEqual([expect.stringMatching(`^${SECRET}B-\\d+$`)]);
      for (const account of ["G", "E", "V", "H"] as const) {
        for (const url of [`/api/databases/${page.items}/rows/${page.moved}`, `/api/pages/${page.moved}`])
          expect((await tracker.client[account].get(url)).body, account).not.toContain(`${SECRET}B-`);
        const { row } = ok(await tracker.rowOf(account, page.moved));
        expect(row.keys, account).toEqual({ [column.id]: expect.stringMatching(/^A-\d+$/) });
      }
    });

    it("stay with an item that has no project any more only for those who read the project they name", async () => {
      const { page, column, client } = tracker;
      const move = async (id: string, project: string[]) =>
        ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.project]: project } }));
      const shared = [
        ["S", page.inB],
        ["E", page.inB],
        ["E", page.alone],
      ] as const;
      for (const [account, id] of shared) tracker.share(account, id, "viewer");
      await move(page.alone, []);
      await move(page.inB, []);
      try {
        const keyOf = async (account: Account, id: string) => {
          const { row } = ok(await tracker.rowOf(account, id));
          const { frames } = await collect(deviceDatabase(app, await tracker.device(account)), { databaseId: page.items, rowId: id });
          const sent = frames.get(JSON.stringify(["row", id]));
          expect(sent?.type === "row" && sent.row.keys, "device").toEqual(row.keys);
          return row.keys?.[column.id];
        };
        expect(await keyOf("T", page.inB)).toMatch(`${SECRET}B-`);
        for (const account of ["S", "E"] as const) expect(await keyOf(account, page.inB), account).toBeUndefined();
        expect(await keyOf("S", page.alone)).toBeUndefined();
        // Also with access to a part off: E may read the project it names.
        expect(await keyOf("E", page.alone)).toMatch(/^A-\d+$/);
      } finally {
        await move(page.alone, [page.a]);
        await move(page.inB, [page.b]);
        tracker.unshare("S", page.inB);
        for (const id of [page.inB, page.alone]) tracker.unshare("E", id);
      }
    });
  });

  it("tells who has one project nothing of a comment on an item from before it came to them, through the backlinks of another", async () => {
    const { page, client } = tracker;
    const say = async (text: string) =>
      ok(await client.O.post(`/api/pages/${page.moved}/comments`, { body: `${text} [@](/page/${page.inA})`, format: "markdown" })).thread.id as string;
    const listed = async (account: Account) => (await client[account].get(`/api/pages/${page.inA}/backlinks`)).body;
    const old = await say(`${SECRET} before`);
    let now: string | undefined;
    app.db.$client.prepare("UPDATE comments SET created_at = 1000 WHERE thread_id = ?").run(old);
    try {
      expect(await listed("O")).toContain(old);
      for (const account of ["G", "E", "V", "H"] as const) {
        expect(await listed(account), account).not.toContain(old);
        expect(await listed(account), account).not.toContain(SECRET);
      }
      now = await say("after");
      for (const account of ["G", "E", "V", "H"] as const) expect(await listed(account), account).toContain(now);
    } finally {
      const { threads } = ok(await client.O.get(`/api/pages/${page.moved}/comments`));
      for (const { id, comments } of threads) if (id === old || id === now) ok(await client.O.delete(`/api/comments/${comments[0].id}`));
    }
  });

  describe(line("Rows to choose from for a filter"), () => {
    it("are the readable ones, and the database is unknown without any", async () => {
      const { page } = tracker;
      const unknown = (await tracker.client.G.get(`/api/databases/${randomUUID()}/rows/search`)).body;
      const readable = [page.inA, page.alone, page.plain, page.moved];
      for (const [account, databaseId, ids] of [
        ...(["G", "E", "V", "H"] as const).map((account) => [account, page.items, readable] as const),
        ...(["G", "E", "V"] as const).map((account) => [account, page.projects, [page.a, page.empty]] as const),
        ["H", page.projects, [page.a]],
        ["S", page.items, [page.alone]],
        ["E", page.notes, [page.elsewhere]],
      ] as const) {
        const answer = await rowsToChoose(account, databaseId);
        if (!on) expect([answer.statusCode, answer.body], account).toEqual([404, unknown]);
        else
          expect(
            [
              ok(answer)
                .rows.map(({ id }: { id: string }) => id)
                .sort(),
              answer.json().more,
            ],
            account,
          ).toEqual([[...ids].sort(), false]);
      }
      for (const [account, databaseId] of [
        ["G", page.sprints],
        ["V", page.sprints],
        ["S", page.projects],
        ["G", page.notes],
      ] as const)
        expect([(await rowsToChoose(account, databaseId)).statusCode, (await rowsToChoose(account, databaseId, SECRET)).body]).toEqual([404, unknown]);
    });

    it("say nothing of a hidden one that has the text", async () => {
      for (const account of partial) {
        const answer = await rowsToChoose(account, tracker.page.items, SECRET);
        if (on) expect(ok(answer)).toEqual({ rows: [], more: false });
        else expect(answer.statusCode).toBe(404);
      }
    });
  });

  describe(line("The window for a new item"), () => {
    const window = "/api/new-item/databases";
    /** Those who may make items, through the project. Everybody else with a part may make none. */
    const makers = ["E", "T", "H"] as const;

    it("lists the items for who may make them, and answers the others as for a database that isn't there", async () => {
      const { page } = tracker;
      for (const account of partial) {
        // The settings hold the options the database is sent with, which the next test compares.
        const reader = tracker.client[account];
        const listed = ok(await reader.get(window)).databases.filter(({ id }: { id: string }) => id === page.items);
        const makes = on && (account === "E" || account === "H");
        expect(listed.length, account).toBe(makes ? 1 : 0);
        if (makes) expect(listed[0].createIn).toContain(page.a);
        const unknown = (await reader.get(`${window}/${randomUUID()}`)).body;
        for (const path of ["", "/people", "/similar?title=item"]) {
          const answer = await reader.get(`${window}/${page.items}${path}`);
          if (makes) expect(answer.statusCode, `${account} ${path}`).toBe(200);
          else expect([answer.statusCode, answer.body], `${account} ${path}`).toEqual([404, unknown]);
        }
      }
    });

    it("tells of readable rows, and of no more than the database itself does", async () => {
      if (!on) return;
      const { page } = tracker;
      for (const account of makers) {
        const reader = tracker.client[account];
        const { settings } = ok(await reader.get(`${window}/${page.items}`));
        const { database } = ok(await reader.get(`/api/databases/${page.items}`));
        expect(settings.createIn, account).toEqual(database.createIn);
        expect(settings.createIn, account).toContain(page.a);
        // The columns and options are those of the database as they are sent it: an option that an item which moved to
        // their project still holds is among them.
        expect(settings.properties, account).toEqual(database.properties);
        // Besides those, nothing of what is hidden. T reads every item.
        if (account === "T") continue;
        const { properties: _, ...rest } = settings;
        withoutTrace(tracker, JSON.stringify(rest), `${account}: the window's settings`);
        const similar = async (title: string) =>
          ok(await searched(tracker, account).get(`${window}/${page.items}/similar?${new URLSearchParams({ title })}`)).items.map(({ id }: { id: string }) => id) as string[];
        expect(await similar("Item of A"), account).toContain(page.inA);
        // A hidden title, typed in full: as for a title that nothing has.
        expect(await similar(`${SECRET} item of B`), account).not.toContain(page.inB);
        // Whoever may not make items in B is not told who has B.
        ok(await searched(tracker, account).get(`${window}/${page.items}/people?project=${page.b}`));
      }
    });

    it("adds files to an item they may write, and to no other", async () => {
      const { page } = tracker;
      for (const account of partial) {
        for (const [id, writes] of [
          [page.inB, false],
          // Rights on a single item follow its project whether or not access to a part is switched on.
          [page.inA, account === "E" || account === "H"],
        ] as const) {
          const answer = await searched(tracker, account).post(`/api/new-item/pages/${id}/files`, { ids: [randomUUID()] });
          // A file that isn't one of the page's is refused by name only where the page may be written.
          expect(answer.statusCode, `${account} ${id === page.inA ? "A" : "B"}`).toBe(writes ? 400 : 404);
        }
      }
    });
  });

  describe(line("Links of an item, and rows to link it with"), () => {
    const linksOf = async (account: Account, id: string) => {
      const reader = account === "T" ? tracker.client.T : searched(tracker, account);
      const { links } = ok(await reader.get(`/api/databases/${tracker.page.items}/rows/${id}`));
      return [links.editable, links.rows.map((row: { id: string }) => row.id)];
    };
    const toLink = (account: Account, row: string, column = tracker.column.blockedBy, q = "") =>
      searched(tracker, account).get(`/api/databases/${tracker.page.items}/rows/search?${new URLSearchParams({ q, row, column })}`);

    it("are the readable ones, and nothing says that there are more", async () => {
      const { page } = tracker;
      expect((await linksOf("T", page.inA))[1]).toEqual(expect.arrayContaining([page.plain, page.inB, page.two, page.none]));
      for (const account of ["G", "E", "V", "H"] as const) {
        const edits = on && (account === "E" || account === "H");
        expect(await linksOf(account, page.inA), account).toEqual([edits, on ? [page.plain] : []]);
        expect(await linksOf(account, page.alone), account).toEqual([edits, on ? [page.plain] : []]);
      }
      expect(await linksOf("S", page.alone)).toEqual([on, []]);
    });

    it("have the key and the state as the item's own page tells them", async () => {
      const { page, column } = tracker;
      if (!on) return;
      for (const account of ["G", "E"] as const) {
        const { links } = ok(await tracker.rowOf(account, page.inA));
        const { row } = ok(await tracker.rowOf(account, page.plain));
        expect(links.rows).toEqual([{ id: page.plain, title: "Plain item", icon: null, pageType: "document", key: row.keys[column.id], done: null }]);
      }
    });

    it("have no key from an ID column that the reader isn't sent, nor does the search find them by it", async () => {
      const { page, column, document, client } = tracker;
      if (!on) return;
      const url = `/api/databases/${page.items}/presentation`;
      const save = async (next: unknown) => ok(await client.O.put(url, { baseVersion: ok(await client.O.get(url)).version, document: next }));
      const { row } = ok(await tracker.rowOf("G", page.plain));
      const key = row.keys[column.id] as string;
      const byKey = async (account: Account) => ok(await toLink(account, page.inB, column.children, key)).rows.map(({ id }: { id: string }) => id);
      expect(await byKey("G")).toEqual([page.plain]);
      // The numbers are for the items of B, which none of them can read.
      await save({ ...document, properties: { ...document.properties, [column.id]: { propertyId: column.project, isAnyOf: [page.b] } } });
      try {
        for (const account of ["G", "E", "V", "H"] as const) {
          const { links, properties } = ok(await tracker.rowOf(account, page.inA));
          expect(properties.map(({ id }: { id: string }) => id)).not.toContain(column.id);
          expect(links.rows, account).toEqual([{ id: page.plain, title: "Plain item", icon: null, pageType: "document", done: null }]);
          const { rows } = ok(await toLink(account, page.inB, column.children));
          expect(rows.length).toBeGreaterThan(0);
          for (const found of rows) expect(found, account).not.toHaveProperty("key");
          expect(await byKey(account), account).toEqual([]);
        }
        const { links } = ok(await client.O.get(`/api/databases/${page.items}/rows/${page.inA}`));
        expect(links.rows.find(({ id }: { id: string }) => id === page.plain).key).toBe(key);
      } finally {
        await save(document);
      }
    });

    it("are looked for among the readable ones, whatever row and column are asked for", async () => {
      const { page, column } = tracker;
      const found = async (account: Account, ...asked: [row: string, column?: string, q?: string]) => {
        const { rows, more } = ok(await toLink(account, ...asked));
        return [rows.map(({ id }: { id: string }) => id).sort(), more];
      };
      const readable = [page.inA, page.alone, page.plain, page.moved].sort();
      for (const account of ["G", "E", "V", "H"] as const) {
        if (!on) {
          expect((await toLink(account, page.inA)).statusCode, account).toBe(404);
          continue;
        }
        expect(await found(account, page.inA), account).toEqual([[page.alone, page.moved].sort(), false]);
        // The cells of a hidden row, which links to readable ones, say nothing: as for a row that doesn't exist.
        for (const row of [page.none, page.two, page.inB, randomUUID()])
          for (const id of [column.blockedBy, column.blocks, column.children]) expect(await found(account, row, id), account).toEqual([readable, false]);
        expect(await found(account, page.inA, column.blockedBy, SECRET)).toEqual([[], false]);
      }
      if (on) expect(await found("S", page.alone)).toEqual([[], false]);
      expect((await toLink("S", page.inA)).statusCode).toBe(on ? 200 : 404);
    });

    it("are refused alike when written, as lists and one by one, whether the item named is hidden, linked or invented", async () => {
      const { page, column } = tracker;
      for (const [account, row] of [
        ["E", page.inA],
        ["H", page.inA],
        ["S", page.alone],
      ] as const) {
        const before = app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, row)).get();
        const answers = [];
        // The one that E and H are sent is theirs to link: see project-leaks-writes.test.ts.
        for (const id of [...(on ? [] : [page.plain]), page.inB, page.none, page.two, page.template, randomUUID()])
          for (const input of [[id], { add: [id] }, { add: [id], remove: [page.inB] }, ...(on ? [] : [{ remove: [id] }])]) {
            const { statusCode, body } = await searched(tracker, account).patch(`/api/databases/${page.items}/rows/${row}`, { values: { [column.blockedBy]: input } });
            answers.push(`${statusCode} ${body}`);
          }
        expect(new Set(answers).size, account).toBe(1);
        expect(answers[0]).toMatch(on ? /^400 .*"unknown_row"/ : /^404 /);
        expect(app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, row)).get()).toEqual(before);
      }
    });

    it("are refused in a column that the writer isn't sent like in one that doesn't exist, whichever rule they break", async () => {
      const { page, column, document, client } = tracker;
      const url = `/api/databases/${page.items}`;
      const save = async (next: unknown) =>
        ok(await client.O.put(`${url}/presentation`, { baseVersion: ok(await client.O.get(`${url}/presentation`)).version, document: next }));
      const add = async (name: string) =>
        ok(await client.O.post(`${url}/properties`, { name, type: "relation", config: { databaseId: page.items } })).property.id as string;
      const [one, many] = [await add(`${SECRET} one`), await add(`${SECRET} many`)];
      ok(await client.O.put(`${url}/properties/${one}/meaning`, { single: true }));
      for (const row of [page.inA, page.alone]) ok(await client.O.patch(`${url}/rows/${row}`, { values: { [one]: [page.inB], [many]: [page.inB, page.two] } }));
      const inB = { propertyId: column.project, isAnyOf: [page.b] };
      const limited = [one, many, column.parent, column.children, column.blockedBy];
      await save({ ...document, properties: { ...document.properties, ...Object.fromEntries(limited.map((id) => [id, inB])) } });
      const cells = () => app.db.select({ id: pages.id, props: pages.props }).from(pages).where(eq(pages.parentId, page.items)).all();
      const before = cells();
      const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
      const inputs = (row: string) => [
        ...[{ add: ids(1) }, { add: ids(2) }, { add: ids(500) }, { add: ids(1), remove: [page.inB] }, { remove: ids(1) }, {}],
        ...[{ add: [page.plain, page.moved] }, { add: [row] }, { add: [page.inB] }, { add: [page.plain] }],
        ...[ids(2), ids(501), [row], null, "text"],
      ];
      try {
        for (const [account, row] of [["S", page.alone] as const, ...(on ? [["E", page.inA] as const, ["H", page.inA] as const] : [])]) {
          const reader = searched(tracker, account);
          const sent = ok(await reader.get(`${url}/rows/${row}`)).properties.map(({ id }: { id: string }) => id);
          // A column with an entry that they may read is sent, whatever the layout says.
          const hidden = limited.filter((id) => account === "S" || (id !== column.children && id !== column.blockedBy));
          for (const id of hidden) expect(sent, account).not.toContain(id);

          const headers = await tracker.device(account);
          const { incarnation } = ok(await app.inject({ method: "GET", url: "/api/mobile/v1/catalog/snapshot", headers })).watermark;
          const byDevice = async (key: string, input: unknown) => {
            const command = { id: timeOrderedId(), type: "row.setCells", dependsOn: [], base: {}, payload: { id: row, databaseId: page.items, values: { [key]: input } } };
            const answer = await app.inject({ method: "POST", url: "/api/mobile/v1/commands", headers, payload: { incarnation, commands: [command] } });
            withoutTrace(tracker, answer.body.replaceAll(key, "…"), `${account}: row.setCells`);
            return `${answer.statusCode} ${answer.body.replaceAll(command.id, "…").replaceAll(key, "…")}`;
          };
          const inBrowser = async (key: string, input: unknown) => {
            const { statusCode, body } = await reader.patch(`${url}/rows/${row}`, { values: { [key]: input } });
            return `${statusCode} ${body}`;
          };
          const byAssistant = async (key: string, input: unknown) => {
            const { body } = await tracker.assistant(account, "update_database_row", { rowId: row, databaseId: page.items, values: { [key]: input } });
            withoutTrace(tracker, body.replaceAll(key, "…"), `${account}: update_database_row`);
            return body.replaceAll(key, "…");
          };
          for (const input of inputs(row)) {
            const said = `${account}: ${JSON.stringify(input).slice(0, 120)}`;
            const unknown = await inBrowser(randomUUID(), input);
            expect(unknown, said).toMatch(/^400 .*Unknown column/);
            for (const key of [...hidden, `${SECRET} one`, `${SECRET} many`]) expect(await inBrowser(key, input), said).toBe(unknown);
          }
          // The same function, so not each rule again: two entries where one is allowed, too many, and the row itself.
          for (const input of [{ add: ids(2) }, { add: ids(500) }, { add: [row] }]) {
            const [device, assistant] = [await byDevice(randomUUID(), input), await byAssistant("No such column", input)];
            for (const id of hidden) expect(await byDevice(id, input), account).toBe(device);
            for (const name of [`${SECRET} one`, `${SECRET} many`]) expect(await byAssistant(name, input), account).toBe(assistant);
          }
          // One they are sent and may not write says so, whatever else is wrong. With rights on a part they may.
          if (on) continue;
          const refused = await inBrowser(column.project, { add: [page.a] });
          expect(refused).toMatch(/^404 /);
          for (const input of inputs(row)) expect(await inBrowser(column.project, input), account).toBe(refused);
        }
        expect(cells()).toEqual(before);
      } finally {
        await save(document);
        for (const id of [one, many]) ok(await client.O.delete(`${url}/properties/${id}`));
      }
      // Several hundred requests, which take their time while other tests run.
    }, 30_000);

    it("keep the hidden ones whatever somebody who isn't sent them writes, and a refusal says nothing of them", async () => {
      const { page, column, ids } = tracker;
      if (!on) return;
      const properties = listProperties(app.db, page.items);
      const prop = properties.find(({ id }) => id === column.blockedBy)!;
      const stored = app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, page.inA)).get()!.props as Record<string, string[]>;
      const cell = stored[prop.id]!;
      const hidden = cell.filter((id) => id !== page.plain);
      expect(hidden.length).toBeGreaterThan(0);
      const written = (input: unknown, value = cell) => {
        const { check, settle } = linkWrites(app.db, ids.E, [prop], { [prop.id]: value }, { [prop.id]: input });
        const checked = check();
        const values: Record<string, unknown> = {};
        settle(values as never);
        return { check: checked[prop.id], cell: values[prop.id] };
      };
      for (const input of [null, [], { remove: [page.plain] }]) expect(written(input)).toEqual({ check: [], cell: hidden });
      // One they weren't sent isn't taken out by naming it, and is checked like an unknown one when added.
      expect(written({ remove: hidden })).toEqual({ check: [], cell });
      expect(written({ add: [hidden[0]] })).toEqual({ check: [hidden[0]], cell });
      expect(written([page.moved])).toEqual({ check: [page.moved], cell: expect.arrayContaining([...hidden, page.moved]) });
      expect(written({ add: [page.moved] }).cell).toEqual([...cell, page.moved]);
    });

    it("in the trash are named to nobody who reads a part, also when an iPad asks for them", async () => {
      const { page, column, client } = tracker;
      const fields = async (account: Account, row: string) => {
        const headers = await tracker.device(account);
        const path = "/api/mobile/v1/commands/revisions";
        const single = ok(await app.inject({ method: "GET", url: `${path}?id=${row}&trashedLinks=1`, headers }));
        const batch = ok(await app.inject({ method: "POST", url: `${path}/batch`, headers, payload: { items: [{ id: row }], trashedLinks: true } }));
        return [single.fields, batch.results[0].target.fields].map((all) => all[`p:${column.blockedBy}`]);
      };
      // One that they never saw, and one that they did.
      for (const gone of [page.inB, page.plain]) {
        ok(await client.O.delete(`/api/pages/${gone}`));
        try {
          for (const [account, row] of [["S", page.alone] as const, ...(on ? [["E", page.inA] as const, ["H", page.inA] as const] : [])])
            for (const field of await fields(account, row)) {
              expect(JSON.stringify(field), account).not.toContain(gone);
              expect(field, account).not.toHaveProperty("trashed");
            }
          // Whoever reads the whole database is told.
          for (const field of await fields("T", page.inA)) expect(field.trashed).toEqual([gone]);
        } finally {
          ok(await client.O.post(`/api/pages/${gone}/restore`));
        }
      }
    });

    it("don't show in the version text of a cell: it is the same with hidden ones and without", async () => {
      const { page, column } = tracker;
      const sqlite = app.db.$client;
      const cell = (row: string) => (app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, row)).get()!.props as Record<string, string[]>)[column.blockedBy]!;
      const put = (row: string, ids: string[]) =>
        sqlite.prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?").run(column.blockedBy, JSON.stringify(ids), row);
      const revision = async (account: Account, row: string) => {
        const headers = await tracker.device(account);
        const answer = ok(await app.inject({ method: "GET", url: `/api/mobile/v1/commands/revisions?id=${row}`, headers }));
        // Before it stands the time of the last write, which is that of any write to the cell.
        return (answer.fields[`p:${column.blockedBy}`].revision as string).split(".")[2];
      };
      for (const [account, row] of [["S", page.alone] as const, ...(on ? [["E", page.inA] as const, ["H", page.inA] as const] : [])]) {
        const stored = cell(row);
        const readable = account === "S" ? [] : [page.plain];
        const others = stored.filter((id) => !readable.includes(id));
        expect(others.length).toBeGreaterThan(1);
        try {
          const text = await revision(account, row);
          for (const ids of [readable, [...others, ...readable], [others[0]!, ...readable]]) {
            put(row, ids);
            expect(await revision(account, row), account).toBe(text);
          }
          // And it does change with one that they are sent.
          if (!readable.length) continue;
          put(row, others);
          expect(await revision(account, row), account).not.toBe(text);
        } finally {
          put(row, stored);
        }
      }
    });

    it("are in the iPad's signed bases as in its copy", async () => {
      const { page, column } = tracker;
      const relations = [column.sprint, column.parent, column.children, column.blockedBy];
      for (const [account, row] of [
        ["E", page.inA],
        ["S", page.alone],
      ] as const) {
        const headers = await tracker.device(account);
        const { values } = ok(await tracker.rowOf(account, row)).row;
        const path = "/api/mobile/v1/commands/revisions";
        const answers = [
          await app.inject({ method: "GET", url: `${path}?id=${row}`, headers }),
          await app.inject({ method: "GET", url: `${path}?id=${row}&trashedLinks=1`, headers }),
          await app.inject({ method: "POST", url: `${path}/batch`, headers, payload: { items: [{ id: row }], trashedLinks: true } }),
        ];
        for (const answer of answers) {
          const { fields, results } = ok(answer);
          for (const id of relations) {
            // Which columns there are is the line of all of the device's commands.
            const field = (fields ?? results[0].target.fields)[`p:${id}`];
            withoutTrace(tracker, JSON.stringify(field), `${account}: bases`);
            expect(field.value).toEqual(values[id] ?? null);
            expect(field).not.toHaveProperty("trashed");
          }
        }
      }
    });
  });

  describe(line("Activity of the item"), () => {
    /** On the web and on a device, which get the same. */
    const ask = async (account: Account, id: string, query = "") => {
      const url = `/api/pages/${id}/activity${query}`;
      const partly = account !== "T" && account !== "O";
      const web = await (partly ? searched(tracker, account) : tracker.client[account]).get(url);
      const device = await app.inject({ method: "GET", url, headers: await tracker.device(account) });
      if (partly) withoutTrace(tracker, `${JSON.stringify(device.headers)}\n${device.body}`, `${account}: activity on the device`);
      expect([device.statusCode, device.body], `${account}: activity on the device`).toEqual([web.statusCode, web.body]);
      if (web.statusCode === 200) expect(mobileRowActivitySchema.parse(web.json()), account).toEqual(web.json());
      return web;
    };
    const list = async (account: Account, id: string, query = "") => ok(await ask(account, id, query)) as ActivityPage;
    const write = async (id: string, values: Record<string, unknown>) =>
      ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values }));

    /** For good: its key is asked for further down. */
    const remove = async (id: string) => {
      ok(await tracker.client.O.delete(`/api/pages/${id}`));
      ok(await tracker.client.O.delete(`/api/pages/${id}/permanent`));
    };

    it("is of the items they read; of another one it is no more than of one that doesn't exist", async () => {
      const { page } = tracker;
      const of = (account: Account, id: string) => ask(account, id);
      const unknown = await of("G", randomUUID());
      expect(unknown.statusCode).toBe(404);
      for (const account of ["G", "E", "V", "H"] as const) {
        expect((await of(account, page.inA)).statusCode).toBe(200);
        for (const id of [page.inB, page.none, page.two]) expect([(await of(account, id)).statusCode, (await of(account, id)).body]).toEqual([404, unknown.body]);
      }
      for (const id of [page.inA, page.inB]) expect((await of("S", id)).body).toBe(unknown.body);
      expect((await list("S", page.alone)).entries.length).toBeGreaterThan(0);
    });

    it("begins for the readers of a project when the item came into it, with that alone", async () => {
      const { page, column } = tracker;
      const all = await list("O", page.moved);
      expect(all.entries.map(({ type }) => type)).toContain("comment");
      expect(JSON.stringify(all)).toContain(SECRET);
      for (const account of ["G", "E", "V", "H"] as const) {
        const { entries, next, unrecorded } = await list(account, page.moved);
        expect([next, unrecorded], account).toEqual([null, false]);
        // Of the project it was in before, the line has a word too: that isn't told.
        expect(entries, account).toMatchObject([
          { type: "change", kind: "row.changed", cells: [{ propertyId: column.project, change: { type: "list", removed: [], added: [{ id: page.a }], moreRemoved: 0 } }] },
        ]);
        expect(entries[0]!.type === "change" && entries[0]!.cells).toHaveLength(1);
      }
      expect((await list("T", page.moved)).entries.length).toBe(all.entries.length);
    });

    it("names no item, column or option they aren't sent, and has no entry for what is left out", async () => {
      const { page, column } = tracker;
      const before = Object.fromEntries(await Promise.all(partial.map(async (account) => [account, await list(account, page.alone)] as const)));
      // Of each, something they may not know: an item, a column, an option, and an item among readable ones.
      await write(page.alone, { [column.sprint]: [] });
      // A column of B is sent while the row has something in it. What it had stays with those who get the column.
      await write(page.alone, { [column.ofB]: `${SECRET} text` });
      await write(page.alone, { [column.ofB]: null });
      await write(page.alone, { [column.blockedBy]: [page.plain, page.two] });
      for (const account of partial) expect(await list(account, page.alone), account).toEqual(before[account]);
      expect((await list("O", page.alone)).entries.length).toBeGreaterThan(before.E!.entries.length + 3);

      await write(page.alone, { [column.blockedBy]: [page.two] });
      for (const account of partial) {
        // S reads no other item: the entry isn't there, and nothing says so.
        const [blocked, ...rest] = account === "S" ? [null, ...(await list(account, page.alone)).entries] : (await list(account, page.alone)).entries;
        if (blocked) expect(blocked, account).toMatchObject({ cells: [{ propertyId: column.blockedBy, change: { removed: [{ id: page.plain }], added: [], moreRemoved: 0 } }] });
        expect(rest, account).toEqual(before[account]!.entries);
      }
      await write(page.alone, { [column.area]: "of-b" });
      for (const account of partial)
        expect((await list(account, page.alone)).entries[0], account).toMatchObject({ cells: [{ propertyId: column.area, change: { type: "some" } }] });
      await write(page.alone, { [column.area]: "used", [column.sprint]: [page.sprint], [column.blockedBy]: [page.plain, page.inB, page.two] });
    });

    const make = async (title: string, project: string) =>
      ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: { [tracker.column.project]: [project] } })).row.id as string;
    /** What comes next has a later moment. */
    const later = () => new Promise((done) => setTimeout(done, 5));

    it("says of the operation with which the item came only that it came: not its old title, nor the other cells", async () => {
      const { page, column, client } = tracker;
      const id = await make(`${SECRET} old name`, page.b);
      await later();
      const values = { [column.estimate]: 42, [column.project]: [page.a] };
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { title: "Clean", values }));
      expect((await list("O", id)).entries.map(told)[0]).toContain(`${SECRET} old name`);
      for (const account of ["G", "E", "V", "H"] as const)
        expect((await list(account, id)).entries.map(told), account).toEqual([expect.stringMatching(/ added Project A to Project$/)]);
      await remove(id);
    });

    it("has nobody's edits of the text that may be from before the item came", async () => {
      const { page, column, ids } = tracker;
      const id = await make("Text", page.b);
      const sqlite = app.db.$client;
      const version = (at: number, who: string) =>
        sqlite
          .prepare("INSERT INTO page_snapshots (id, page_id, title, content, created_at, authors) VALUES (?, ?, 'x', '{}', ?, ?)")
          .run(randomUUID(), id, at, JSON.stringify([who]));
      const editors = async () => (await list("E", id)).entries.flatMap((entry) => (entry.type === "text" ? [entry.person?.id] : []));
      sqlite.prepare("DELETE FROM page_snapshots WHERE page_id = ?").run(id);
      version(Date.now() - 5000, ids.S);
      await later();
      await write(id, { [column.project]: [page.a] });
      await later();
      // Whose edits it has began before.
      version(Date.now(), ids.T);
      expect(await editors()).toEqual([]);
      version(Date.now() + 5, ids.O);
      expect(await editors()).toEqual([ids.O]);
      await remove(id);
    });

    it("doesn't say that an item they couldn't open was linked, once it is deleted", async () => {
      const { page, column, client } = tracker;
      const [id, gone] = [await make("Gone", page.a), await make(`${SECRET} gone`, page.b)];
      await write(id, { [column.blockedBy]: [gone] });
      ok(await client.O.delete(`/api/pages/${gone}`));
      expect((await list("O", id)).entries.map(told).join()).toContain("a deleted item");
      for (const account of ["G", "E", "V", "H"] as const)
        expect((await list(account, id)).entries.map(told), account).toEqual([expect.stringMatching(/ created this item$/)]);
      await remove(id);
      ok(await client.O.delete(`/api/pages/${gone}/permanent`));
    });

    it("names an automation to those who may see it, and nobody a number the item had in another project", async () => {
      const { page, column, client } = tracker;
      const id = await make("Automated", page.a);
      const rule = {
        name: `${SECRET} rule`,
        trigger: { type: "property_changed", propertyId: column.estimate },
        steps: [{ type: "update_row", values: { [column.area]: "everywhere" } }],
      };
      const { automation } = ok(await client.O.post(`/api/databases/${page.items}/automations`, rule));
      await write(id, { [column.estimate]: 9 });
      await app.automations.idle();
      expect((await list("O", id)).entries.map(told)[0]).toMatch(new RegExp(`^Automation “${SECRET} rule” `));
      // T reads the whole database, and edits nothing in it.
      for (const account of ["T", "G", "E", "V", "H"] as const) {
        const { entries } = await list(account, id);
        expect(told(entries[0]!), account).toMatch(/^An automation /);
        expect(JSON.stringify(entries), account).not.toContain(SECRET);
      }
      ok(await client.O.delete(`/api/automations/${automation.id}`));

      const moved = await make("Numbered", page.b);
      await later();
      await write(moved, { [column.project]: [page.a] });
      expect(app.db.$client.prepare("SELECT count(*) FROM row_changes WHERE row_id = ? AND cells LIKE ?").pluck().get(moved, `%${column.id}%`)).toBeGreaterThan(0);
      for (const account of ["O", "G", "E", "V", "H"] as const) expect(JSON.stringify(await list(account, moved)), account).not.toContain(column.id);
      for (const one of [id, moved]) await remove(one);
    });

    it("lets others go first while it looks through many lines that aren't for them, and asks for their access again then", async () => {
      const { page, column, ids } = tracker;
      const id = await make("Many", page.a);
      const line = app.db.$client.prepare(
        "INSERT INTO row_changes (row_id, database_id, at, operation, depth, kind, source, actor_id, cells) SELECT row_id, database_id, ?, randomblob(16), 0, 1, source, actor_id, ? FROM row_changes WHERE row_id = ? LIMIT 1",
      );
      const start = Date.now() + 1000;
      const hidden = JSON.stringify({ [column.ofB]: [null, SECRET, { column: `${SECRET} column of B` }] });
      app.db.$client.transaction(() => {
        for (let i = 0; i < 3500; i++) line.run(start + i, hidden, id);
      })();
      let others = 0;
      let done = false;
      const count = () => void (done || (others++, setImmediate(count)));
      setImmediate(count);
      // All of it is read, so nothing says how much there was.
      const { entries, next } = await listActivity(app.db, ids.E, id);
      done = true;
      expect([entries.map(told), next]).toEqual([[expect.stringMatching(/ created this item$/)], null]);
      expect(others).toBeGreaterThanOrEqual(3);

      const reading = listActivity(app.db, ids.E, id);
      app.db.$client.prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(id);
      await expect(reading).rejects.toMatchObject({ statusCode: 404 });
      app.db.$client.prepare("UPDATE pages SET deleted_at = NULL WHERE id = ?").run(id);
      await remove(id);
    });

    it("counts its pages and its cursor by what they read", async () => {
      const { page, column } = tracker;
      const id = ok(await tracker.client.O.post(`/api/databases/${page.items}/rows`, { title: "Long", values: { [column.project]: [page.a] } })).row.id as string;
      const line = app.db.$client.prepare(
        "INSERT INTO row_changes (row_id, database_id, at, operation, depth, kind, source, actor_id, cells) SELECT row_id, database_id, ?, randomblob(16), 0, 1, source, actor_id, ? FROM row_changes WHERE row_id = ? LIMIT 1",
      );
      const start = Date.now() + 1000;
      app.db.$client.transaction(() => {
        // Three hidden ones for each they may read, 60 of these.
        for (let i = 0; i < 240; i++) {
          const cells = i % 4 ? { [column.ofB]: [null, `${SECRET} ${i}`, { column: `${SECRET} column of B` }] } : { [column.project]: [[], [page.a], { column: "Project", databaseId: page.projects }] };
          line.run(start + i, JSON.stringify(cells), id);
        }
      })();
      const first = await list("E", id);
      expect(first.entries).toHaveLength(50);
      const last = first.entries.at(-1)!;
      // The cursor names the last entry they got, and nothing of what comes after it.
      expect(Buffer.from(first.next!, "base64url").toString()).toBe(`${Date.parse(last.at)}:${last.id}`);
      const second = await list("E", id, `?cursor=${first.next}`);
      expect(second.entries.filter(({ type }) => type === "change")).toHaveLength(11);
      expect(second.next).toBeNull();
      expect((await list("O", id)).entries).toHaveLength(50);
      await remove(id);
    });

    it("tells the names of a deleted column and a deleted option to those with the whole database only", async () => {
      const { page, client } = tracker;
      const properties = `/api/databases/${page.items}/properties`;
      const gone = ok(await client.O.post(properties, { name: "Went away", type: "text" })).property.id as string;
      const option = { id: "went", name: "Went too", color: "gray" };
      const choice = ok(await client.O.post(properties, { name: "Choice", type: "select", config: { options: [option] } })).property.id as string;
      await write(page.alone, { [gone]: "Its text" });
      await write(page.alone, { [choice]: "went" });
      ok(await client.O.patch(`${properties}/${choice}`, { config: { options: [] } }));
      ok(await client.O.delete(`${properties}/${gone}`));
      for (const account of ["O", "T"] as const) {
        const said = JSON.stringify(await list(account, page.alone));
        for (const name of ["Went away", "Its text", "Went too"]) expect(said, account).toContain(name);
      }
      for (const account of partial) {
        const { entries } = await list(account, page.alone);
        const said = JSON.stringify(entries);
        for (const name of ["Went away", "Its text", "Went too", gone, '"column":"option"']) expect(said, `${account}: ${name}`).not.toContain(name);
        // The column is there: that it changed is told, whatever became of the option.
        expect(entries.slice(0, 2), account).toMatchObject(Array(2).fill({ cells: [{ propertyId: choice, name: "Choice", change: { type: "some" } }] }));
      }
      ok(await client.O.delete(`${properties}/${choice}`));
      for (const account of partial) expect(JSON.stringify(await list(account, page.alone)), account).not.toContain("Choice");
    });

    it("ends with their access", async () => {
      const { page, column } = tracker;
      const id = ok(await tracker.client.O.post(`/api/databases/${page.items}/rows`, { title: "Leaves", values: { [column.project]: [page.a] } })).row.id as string;
      expect((await list("E", id)).entries.length).toBeGreaterThan(0);
      await write(id, { [column.project]: [page.b] });
      expect((await ask("E", id)).statusCode).toBe(404);
      await remove(id);
    });
  });

  describe(line("Items that a text links to: key, title, status"), () => {
    it("are those of the items the person reads, and nothing is said of the others", async () => {
      const { page, column, client } = tracker;
      const text = await client.O.createPage(tracker.workspaceId, "Text with links");
      const targets = ["inA", "alone", "plain", "moved", "inB", "none", "two"] as const;
      const content = { type: "doc", content: [{ type: "paragraph", content: targets.map((name) => ({ type: "pageLink", attrs: { pageId: page[name] } })) }] };
      ok(await client.O.put(`/api/pages/${text}/content`, { content }));
      const comment = targets.map((name) => `[@](/page/${page[name]})`).join(" ");
      ok(await client.O.post(`/api/pages/${text}/comments`, { body: comment, format: "markdown" }));
      const keys = Object.fromEntries(
        targets.map((name) => [
          name,
          app.db.$client.prepare("SELECT key FROM item_keys WHERE property_id = ? AND page_id = ? AND current = 1").pluck().get(column.id, page[name]) as
            string | undefined,
        ]),
      ) as Partial<Record<(typeof targets)[number], string>>;
      const readable = { G: ["inA", "alone", "plain", "moved"], S: ["alone"] } as const;
      for (const account of partial) {
        tracker.share(account, text, "viewer");
        const theirs: readonly string[] = account === "S" ? readable.S : readable.G;
        const links = ok(await client[account].get(`/api/pages/${text}/links`));
        expect(Object.keys(links.items).sort(), account).toEqual(
          targets
            .filter((name) => theirs.includes(name))
            .map((name) => page[name])
            .sort(),
        );
        expect(links.unavailable.length, account).toBe(targets.length - theirs.length);
        // Those of its comments are the same.
        const inComments = ok(await client[account].get(`/api/pages/${text}/comments/links`));
        expect(inComments, account).toEqual({ ...links, pages: expect.arrayContaining(links.pages), unavailable: expect.arrayContaining(links.unavailable) });
        expect(inComments.pages.length, account).toBe(links.pages.length);
        const { markdown, items } = ok(await client[account].get(`/api/pages/${text}/content`));
        expect(items, account).toEqual(links.items);
        for (const name of targets) {
          const key = keys[name];
          if (!key) continue;
          expect(links.items[page[name]]?.key, `${account}: ${name}`).toBe(theirs.includes(name) ? key : undefined);
          expect(markdown.includes(`[${key} `), `${account}: ${name}`).toBe(theirs.includes(name));
          // Typed by them, the key finds what the link shows.
          const typed = ok(await searched(tracker, account).get(`/api/items/by-keys?keys=${key}`)).items as { page: { id: string } }[];
          expect(
            typed.map((found) => found.page.id),
            `${account}: ${name}`,
          ).toEqual(theirs.includes(name) ? [page[name]] : []);
        }
        // The ids are the text's own.
        for (const answer of [markdown, JSON.stringify(links), JSON.stringify(items), JSON.stringify(inComments)]) expect(answer, account).not.toContain(SECRET);
      }
      ok(await client.O.delete(`/api/pages/${text}`));
    });
  });

  describe(line("Web links of an item"), () => {
    const at = (id: string, link = "") => `/api/pages/${id}/web-links${link && `/${link}`}`;
    /** Nothing is fetched for it: `.invalid` is no name of a host. */
    const address = (name: string) => ({ url: `https://${name}.invalid/` });
    const says = ({ statusCode, body }: LightMyRequestResponse) => [statusCode, body];

    it("follow the role on the item: read, added, renamed and removed, or as unknown as an invented one", async () => {
      const { page, client } = tracker;
      const made: [string, string][] = [];
      const put = async (id: string, url: string) => {
        const { link } = ok(await client.O.post(at(id), address(url)));
        made.push([id, link.id]);
        return link.id as string;
      };
      const shown = await put(page.inA, "shown");
      const own = await put(page.alone, "alone");
      const closed = [page.inB, page.none, page.two];
      const hidden = new Map<string, string>();
      for (const id of closed) hidden.set(id, await put(id, `${SECRET}-${id}`));
      try {
        for (const account of partial) {
          const reader = searched(tracker, account);
          const open: [string, string][] =
            account === "S"
              ? [[page.alone, own]]
              : [
                  [page.inA, shown],
                  [page.alone, own],
                ];
          const may = ["E", "H", "S"].includes(account);
          for (const [id, link] of open) {
            expect(ok(await reader.get(at(id))), account).toEqual({ links: [expect.objectContaining({ id: link })], canEdit: may });
            expect(ok(await tracker.rowOf(account, id)).webLinks, account).toHaveLength(1);
            const answers = [
              await reader.patch(at(id, link), { title: "Renamed" }),
              await reader.post(at(id), address(`by-${account}`)),
              ...(may ? [] : [await reader.delete(at(id, link))]),
            ];
            expect(
              answers.map(({ statusCode }) => statusCode),
              account,
            ).toEqual(may ? [200, 200] : [404, 404, 404]);
            if (may) ok(await reader.delete(at(id, answers[1]!.json().link.id)));
          }
          const unknown = randomUUID();
          for (const id of [...closed, ...(account === "S" ? [page.inA] : [])]) {
            const link = hidden.get(id) ?? shown;
            const tried = async (id: string) =>
              [
                await reader.get(at(id)),
                await reader.post(at(id), address("tried")),
                await reader.patch(at(id, link), { title: "Tried" }),
                await reader.delete(at(id, link)),
              ].map(says);
            const answers = await tried(id);
            expect(
              answers.map(([status]) => status),
              account,
            ).toEqual([404, 404, 404, 404]);
            expect(answers, account).toEqual(await tried(unknown));
          }
        }
        // T reads every item, and edits those of A.
        for (const id of closed) expect(ok(await client.T.get(at(id)))).toMatchObject({ links: [{ id: hidden.get(id) }], canEdit: false });
        expect(ok(await client.T.get(at(page.inA))).canEdit).toBe(true);
      } finally {
        for (const [id, link] of made) ok(await client.O.delete(at(id, link)));
      }
    });
  });

  it("tells of a changed web link only those who may read its item", async () => {
    const { page, client, ids } = tracker;
    const told = new Map<Account, string[]>();
    for (const account of [...partial, "T"] as const)
      app.liveEvents.connect(ids[account], {
        write: (chunk: string) => {
          const event = JSON.parse(chunk.replace(/^data: /, "")) as { type: string; pageId: string };
          if (event.type === "web-links") told.set(account, [...(told.get(account) ?? []), event.pageId]);
        },
        end() {},
      } as unknown as ServerResponse);
    for (const [id, readers] of [
      [page.inA, ["E", "G", "H", "T", "V"]],
      [page.alone, ["E", "G", "H", "S", "T", "V"]],
      [page.inB, ["T"]],
      [page.none, ["T"]],
    ] as const) {
      app.liveEvents.flush();
      told.clear();
      const { link } = ok(await client.O.post(`/api/pages/${id}/web-links`, { url: "https://told.invalid/" }));
      app.liveEvents.flush();
      expect([...told.keys()].sort()).toEqual(readers);
      expect(new Set([...told.values()].flat())).toEqual(new Set([id]));
      ok(await client.O.delete(`/api/pages/${id}/web-links/${link.id}`));
    }
  });

  describe(line("Pages linked to an item, and items linked to a page"), () => {
    const at = (id: string, target = "") => `/api/pages/${id}/page-links${target && `/${target}`}`;
    const says = ({ statusCode, body }: LightMyRequestResponse) => [statusCode, body];
    const shown = (answer: { links: { id: string }[]; linkedFrom: { id: string }[] }) => [
      answer.links.map(({ id }) => id),
      answer.linkedFrom.map(({ id }) => id),
    ];

    it("show only what can be read at both ends, and are added and removed only between such pages", async () => {
      const { page, client } = tracker;
      // Pages of the space that only the owner has.
      const secretPage = ok(
        await client.O.post("/api/pages", { workspaceId: ok(await client.O.get(`/api/pages/${page.inA}`)).page.workspaceId, title: `${SECRET} spec` }),
      ).page.id as string;
      const made: [string, string][] = [];
      const put = async (id: string, target: string) => {
        ok(await client.O.post(at(id), { pageId: target }));
        made.push([id, target]);
      };
      await put(page.inA, page.plain);
      await put(page.inA, page.inB);
      await put(page.inA, secretPage);
      await put(page.none, page.inA);
      await put(page.alone, page.inA);
      await put(page.inB, page.alone);
      try {
        for (const account of partial) {
          const reader = searched(tracker, account);
          const may = ["E", "H", "S"].includes(account);
          const inProject = account !== "S";
          expect(ok(await reader.get(at(page.alone))), account).toEqual(
            inProject
              ? { links: [expect.objectContaining({ id: page.inA })], linkedFrom: [], canEdit: may }
              : // Nothing says that there are two links.
                { links: [], linkedFrom: [], canEdit: true },
          );
          if (inProject) {
            const answer = ok(await reader.get(at(page.inA)));
            expect(shown(answer), account).toEqual([[page.plain], [page.alone]]);
            expect(answer.canEdit, account).toBe(may);
            expect(shown(ok(await reader.get(at(page.plain)))), account).toEqual([[], [page.inA]]);
          }
          // Of a page that they can't read, nothing is said: as of one that doesn't exist.
          const unknown = randomUUID();
          const holder = inProject ? page.inA : page.alone;
          const tried = async (target: string) => [await reader.post(at(holder), { pageId: target }), await reader.delete(at(holder, target))].map(says);
          const absent = await tried(unknown);
          expect(
            absent.map(([status]) => status),
            account,
          ).toEqual([404, 404]);
          for (const target of [page.inB, page.none, secretPage]) expect(await tried(target), `${account}: ${target}`).toEqual(absent);
          for (const id of [page.inB, page.none, secretPage, ...(inProject ? [] : [page.inA])]) {
            const answers = [await reader.get(at(id)), await reader.post(at(id), { pageId: holder }), await reader.delete(at(id, holder))].map(says);
            const invented = [await reader.get(at(unknown)), await reader.post(at(unknown), { pageId: holder }), await reader.delete(at(unknown, holder))].map(
              says,
            );
            expect(
              answers.map(([status]) => status),
              account,
            ).toEqual([404, 404, 404]);
            expect(answers, account).toEqual(invented);
          }
        }
        // Who may edit the items of A links them with what they can read, and takes that away again.
        for (const account of ["E", "H"] as const) {
          const writer = searched(tracker, account);
          ok(await writer.post(at(page.plain), { pageId: page.alone }));
          expect(shown(ok(await writer.get(at(page.alone)))), account).toEqual([[page.inA], [page.plain]]);
          ok(await writer.delete(at(page.plain, page.alone)));
          // The link to what they can't read stays, whatever they do.
          expect((await writer.delete(at(page.inA, page.inB))).statusCode, account).toBe(404);
        }
        for (const account of ["G", "V"] as const) expect((await client[account].post(at(page.plain), { pageId: page.alone })).statusCode, account).toBe(404);
        // T reads every item of the tracker, and nothing of the space beside it.
        expect(shown(ok(await client.T.get(at(page.inA))))).toEqual([
          [page.plain, page.inB],
          [page.none, page.alone],
        ]);
        expect(shown(ok(await client.O.get(at(page.inA))))).toEqual([
          [page.plain, page.inB, secretPage],
          [page.none, page.alone],
        ]);
      } finally {
        for (const [id, target] of made) ok(await client.O.delete(at(id, target)));
        ok(await client.O.delete(`/api/pages/${secretPage}`));
      }
    });
  });

  it("tells of a changed link between pages only those who may read both", async () => {
    const { page, client, ids } = tracker;
    const told = new Map<Account, string[]>();
    for (const account of [...partial, "T"] as const)
      app.liveEvents.connect(ids[account], {
        write: (chunk: string) => {
          const event = JSON.parse(chunk.replace(/^data: /, "")) as { type: string; pageId: string };
          if (event.type === "page-links") told.set(account, [...(told.get(account) ?? []), event.pageId]);
        },
        end() {},
      } as unknown as ServerResponse);
    for (const [id, target, readers] of [
      [page.inA, page.plain, ["E", "G", "H", "T", "V"]],
      [page.alone, page.inA, ["E", "G", "H", "T", "V"]],
      [page.inA, page.inB, ["T"]],
      [page.none, page.inA, ["T"]],
    ] as const) {
      app.liveEvents.flush();
      told.clear();
      ok(await client.O.post(`/api/pages/${id}/page-links`, { pageId: target }));
      app.liveEvents.flush();
      expect([...told.keys()].sort(), `${id} ${target}`).toEqual(readers);
      expect(new Set([...told.values()].flat())).toEqual(new Set([id, target]));
      told.clear();
      ok(await client.O.delete(`/api/pages/${id}/page-links/${target}`));
      app.liveEvents.flush();
      expect([...told.keys()].sort()).toEqual(readers);
    }
  });

  describe(line("A page by the key of an item"), () => {
    const keyOf = (id: string, current = 1) =>
      app.db.$client
        .prepare("SELECT key FROM item_keys WHERE property_id = ? AND page_id = ? AND current = ?")
        .pluck()
        .get(tracker.column.id, id, current) as string;
    /** By key, in the browser and on the device, which must answer the same. */
    const byKey = async (account: Account, key: string) => {
      const url = `/api/items/by-key/${key}`;
      const answer = await searched(tracker, account).get(url);
      const device = await app.inject({ method: "GET", url, headers: await tracker.device(account) });
      withoutTrace(tracker, `${JSON.stringify(device.headers)}\n${device.body}`, `${account}: the device's items by key`);
      expect([device.statusCode, device.body], `${account}: the device's items by key`).toEqual([answer.statusCode, answer.body]);
      return answer;
    };
    /** The answer as it is, to compare with that of a key that never existed. */
    const asked = async (account: Account, key: string) => {
      const { statusCode, body } = await byKey(account, key);
      return [statusCode, body];
    };
    const opens = async (account: Account, key: string) => ok(await byKey(account, key)).matches.map(({ id }: { id: string }) => id);
    /** What search finds by the key; hidden items are in no answer at all (`searched`). */
    const bySearch = async (account: Account, key: string) =>
      ok(await searched(tracker, account).get(`/api/search?q=${key}`)).results.flatMap((r: { id: string; key?: string }) => (r.key ? [r.id] : []));

    it("opens an item of the project, and is unknown like a key that never existed for any other", async () => {
      const { page } = tracker;
      const secret = [keyOf(page.inB), keyOf(page.none), keyOf(page.moved, 0)];
      expect(secret.every((key) => key.startsWith(SECRET))).toBe(true);
      // The item in two projects is hidden whichever project its key is from: an earlier write may have given it one of A.
      const hidden = [...secret, keyOf(page.two)];
      for (const account of ["G", "E", "V", "H"] as const) {
        const never = await asked(account, "A-999");
        expect(never[0]).toBe(404);
        for (const id of [page.inA, page.plain, page.moved]) {
          expect(await opens(account, keyOf(id).toLowerCase()), account).toEqual([id]);
          expect(await bySearch(account, keyOf(id)), account).toEqual([id]);
        }
        for (const key of hidden) {
          expect(await asked(account, key), `${account}: ${key}`).toEqual(never);
          expect(await bySearch(account, key), `${account}: ${key}`).toEqual([]);
        }
      }
      for (const account of ["T", "O"] as const) {
        for (const [key, id] of [
          [keyOf(page.inB), page.inB],
          [keyOf(page.moved, 0), page.moved],
        ] as const)
          expect(ok(await tracker.client[account].get(`/api/items/by-key/${key}`)).matches, account).toMatchObject([{ id }]);
      }
      expect(await opens("S", keyOf(page.alone))).toEqual([page.alone]);
      for (const key of [keyOf(page.inA), ...hidden]) expect(await asked("S", key), key).toEqual(await asked("S", "A-999"));
    });

    it("answers a row route and an assistant the same way", async () => {
      const { page } = tracker;
      const row = (account: Account, key: string) => searched(tracker, account).get(`/api/databases/${page.items}/rows/${key}`);
      for (const account of ["G", "E", "S"] as const) {
        const never = await row(account, "A-999");
        for (const key of [keyOf(page.inB), keyOf(page.moved, 0)]) {
          const answer = await row(account, key);
          expect([answer.statusCode, answer.body], account).toEqual([never.statusCode, never.body]);
          const told = await tracker.assistant(account, "read_page", { pageId: key });
          withoutTrace(tracker, told.body.replaceAll(key, "A-999"), `${account}: assistant`);
          expect(told.body.replaceAll(key, "A-999"), account).toBe((await tracker.assistant(account, "read_page", { pageId: "A-999" })).body);
        }
      }
      expect(ok(await row("E", keyOf(page.inA))).row.id).toBe(page.inA);
      expect((await tracker.assistant("E", "read_page", { pageId: keyOf(page.inA) })).body).toContain("Item of A");
    });

    it("offers no row to choose for a key left behind in a project that isn't theirs", async () => {
      const { page } = tracker;
      const choose = (account: Account, q: string) => rowsToChoose(account, page.items, q);
      for (const account of partial) {
        const never = await choose(account, "A-999");
        for (const key of [keyOf(page.inB), keyOf(page.moved, 0)]) {
          const answer = await choose(account, key);
          expect([answer.statusCode, answer.body], account).toEqual([never.statusCode, never.body]);
        }
      }
      const former = keyOf(page.moved, 0);
      const found = ok(await tracker.client.T.get(`/api/databases/${page.items}/rows/search?q=${former}`)).rows;
      expect(found.map(({ id }: { id: string }) => id)).toEqual([page.moved]);
      const device = { method: "GET", url: `/api/mobile/v1/database/rows?databaseId=${page.items}&q=${former}`, headers: await tracker.device("T") } as const;
      expect(ok(await app.inject(device)).rows).toEqual(found);
    });

    it("is unknown once the item left the project, or the share ended", async () => {
      const { page, column, client } = tracker;
      const key = keyOf(page.inA);
      const move = async (project: string) =>
        ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inA}`, { values: { [column.project]: [project] } }));
      const never = await asked("V", "A-999");
      await move(page.b);
      try {
        for (const one of [key, keyOf(page.inA)]) expect(await asked("V", one), one).toEqual(never);
      } finally {
        await move(page.a);
      }
      expect([keyOf(page.inA), await opens("V", key)]).toEqual([key, [page.inA]]);
      tracker.unshare("V", page.a);
      try {
        expect(await asked("V", key)).toEqual(never);
      } finally {
        tracker.share("V", page.a, "viewer");
      }
    });
  });

  describe(line("Groups of a board"), () => {
    /** What the browser gets, and the device the same. */
    const ask = async (account: Account, id: string, property: string) => {
      const answer = await searched(tracker, account).get(`/api/databases/${id}/groups?${new URLSearchParams({ property })}`);
      const device = await app.inject({
        method: "GET",
        url: `/api/mobile/v1/database/groups?${new URLSearchParams({ databaseId: id, property })}`,
        headers: await tracker.device(account),
      });
      withoutTrace(tracker, `${JSON.stringify(device.headers)}\n${device.body}`, `${account}: the device's groups`);
      expect([device.statusCode, device.body], `${account}: the device's groups`).toEqual([answer.statusCode, answer.body]);
      return answer;
    };
    const columnOf = async (name: string) => byName(ok(await tracker.client.O.get(`/api/databases/${tracker.page.items}/properties`)).properties, name)!.id;

    it("are the readable projects, and the database is unknown to who doesn't have it", async () => {
      const { page, column } = tracker;
      const unknown = (await tracker.client.G.get(`/api/databases/${randomUUID()}/groups?property=${column.project}`)).body;
      for (const [account, ids] of [
        ...(["G", "E", "V"] as const).map((account) => [account, [page.a, page.empty]] as const),
        ["H", [page.a]],
        ["S", null],
      ] as const) {
        const answer = await ask(account, page.items, column.project);
        if (!on || !ids) expect([answer.statusCode, answer.body], account).toEqual([404, unknown]);
        else {
          const { rows, nextCursor, writable, readOnly } = ok(answer);
          const edits = account === "E" || account === "H";
          expect([rows.map(({ id }: { id: string }) => id).sort(), nextCursor, writable, readOnly], account).toEqual([[...ids].sort(), null, edits, edits ? [""] : undefined]);
        }
      }
      for (const [account, id] of [
        ["G", page.sprints],
        ["S", page.projects],
        ["G", page.notes],
      ] as const)
        expect((await ask(account, id, column.project)).body).toBe(unknown);
    });

    it("say nothing of a related database that is hidden, nor that there is one", async () => {
      const sprint = await columnOf("Sprint");
      for (const account of ["G", "E", "V", "H"] as const) {
        const answer = await ask(account, tracker.page.items, sprint);
        const invented = await ask(account, tracker.page.items, randomUUID());
        if (!on) expect([answer.statusCode, answer.body]).toEqual([404, invented.body]);
        // A column they are sent is one without rows; one they are not sent is unknown.
        else if (answer.statusCode === 200) expect(answer.json()).toEqual({ rows: [], nextCursor: null, writable: false });
        else expect([answer.statusCode, answer.json().error]).toEqual([400, invented.json().error]);
      }
    });
  });

  describe(line("A board grouped by items of the tracker: groups in order, folded, and the condition on them"), () => {
    it("names only readable items, the same on the web and the device, and saving it there loses none", async () => {
      const { page, column, client } = tracker;
      const at = `/api/databases/${page.reports}`;
      const items = byName(ok(await client.O.get(`${at}/properties`)).properties, "Items")!.id;
      const board = ok(await client.O.post(`${at}/views`, { name: "Board", type: "board" })).view.id as string;
      const list = [page.inB, page.plain, page.none];
      const relatedGroups = { filters: [{ propertyId: column.ofB, operator: "contains", value: SECRET }] };
      const config = { groupBy: items, groupOrder: list, collapsedGroups: list, relatedGroups };
      try {
        ok(await client.O.patch(`${at}/views/${board}`, { config }));
        const own = on ? [page.plain] : [];
        const expected = { groupBy: items, groupOrder: own, collapsedGroups: own };
        const configOf = (views: { id: string; config: object }[]) => views.find(({ id }) => id === board)!.config;
        for (const account of ["G", "E"] as const) {
          expect(configOf(ok(await searched(tracker, account).get(at)).database.views), account).toEqual(expected);
          const headers = await tracker.device(account);
          const { frames } = await collect(deviceDatabase(app, headers), { databaseId: page.reports });
          withoutTrace(tracker, JSON.stringify([...frames.values()]), `${account}: copy`);
          expect(configOf([...frames.values()].flatMap((frame) => (frame.type === "view" ? [frame.view] : []))), account).toEqual(expected);
          const query = new URLSearchParams({ id: board, kind: "view", databaseId: page.reports });
          const revisions = await app.inject({ method: "GET", url: `/api/mobile/v1/commands/revisions?${query}`, headers });
          // Changing views takes an editor.
          expect(revisions.statusCode, account).toBe(account === "E" ? 200 : 404);
          withoutTrace(tracker, revisions.body, `${account}: revisions`);
        }
        ok(await searched(tracker, "E").patch(`${at}/views/${board}`, { config: { ...expected, showPreview: true } }));
        const after = configOf(ok(await client.O.get(at)).database.views) as typeof config;
        expect(after).toMatchObject({ relatedGroups, showPreview: true });
        expect([[...after.groupOrder].sort(), [...after.collapsedGroups].sort()]).toEqual([[...list].sort(), [...list].sort()]);
      } finally {
        ok(await client.O.delete(`${at}/views/${board}`));
      }
    });
  });

  describe(line("The iPad: names of the projects that conditions of the layout name"), () => {
    it("sends those of readable projects alone, and starts anew when access to them ends", async () => {
      const { page, document } = tracker;
      const read = deviceDatabase(app, await tracker.device("T"));
      const selector = { databaseId: page.items };
      const sent = async () => {
        const { frames, page: last } = await collect(read, selector);
        // T reads all items, so the layout comes whole, with the ids of all projects.
        expect((frames.get("presentation") as { document: unknown }).document).toEqual(document);
        const projects = [...frames.values()].filter((frame) => frame.type === "relatedRow" && frame.databaseId === page.projects);
        return { projects, titles: projects.flatMap((frame) => (frame.type === "relatedRow" ? [frame.label.title] : [])).sort(), cursor: last.cursor };
      };
      const before = await sent();
      expect(before.titles).toEqual([`${SECRET} project B`, "Project A"].sort());
      tracker.unshare("T", page.projects);
      try {
        const answer = await read("changes", selector, before.cursor);
        expect([answer.statusCode, answer.json().reason]).toEqual([409, "grants_changed"]);
        const after = await sent();
        // Its share of project A alone counts once access to a part is on.
        expect(after.titles).toEqual(on ? ["Project A"] : []);
        expect(JSON.stringify(after.projects)).not.toContain(SECRET);
        expect(JSON.stringify(after.projects)).not.toContain(page.b);
      } finally {
        tracker.share("T", page.projects, "viewer");
      }
    });
  });

  describe(line("The iPad: related rows after one of two shares ended"), () => {
    it("the copy starts anew, without the row", async () => {
      const { page, client } = tracker;
      const selector = { databaseId: page.items, rowId: page.alone };
      // S has the item, and the two items that block it: one shared alone, and one that is hidden without its share.
      for (const id of [page.plain, page.two]) tracker.share("S", id, "viewer");
      try {
        const read = deviceDatabase(app, await tracker.device("S"));
        const rowsOf = ({ frames }: Awaited<ReturnType<typeof collect>>) =>
          [...frames.values()].flatMap((frame) => (frame.type === "relatedRow" ? [frame.raw.id] : [])).sort();
        const copy = await collect(read, selector);
        expect(rowsOf(copy)).toEqual(on ? [page.plain, page.two].sort() : []);
        // Nothing changed: the copy holds.
        const same = responsePage(await read("changes", selector, copy.page.cursor));
        expect(same.changes).toEqual([]);
        // A row that comes or goes elsewhere in the tracker doesn't start it anew either.
        const added = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title: `${SECRET} new item` })).row.id;
        expect(responsePage(await read("changes", selector, same.cursor)).changes).toEqual([]);
        ok(await client.O.delete(`/api/pages/${added}`));

        tracker.unshare("S", page.two);
        const answer = await read("changes", selector, same.cursor);
        if (!on) return expect(answer.statusCode).toBe(200);
        expect([answer.statusCode, answer.json()]).toEqual([409, expect.objectContaining({ error: "database_projection_reset", reason: "grants_changed" })]);
        withoutTrace(tracker, answer.body, "reset");
        const anew = await collect(read, selector);
        expect(rowsOf(anew)).toEqual([page.plain]);
        withoutTrace(tracker, JSON.stringify([...anew.frames.values()]), "copy");
      } finally {
        for (const id of [page.plain, page.two]) tracker.unshare("S", id);
      }
    });

    it.runIf(on)("a row that moves to a hidden project leaves the copy, also while it is being sent", async () => {
      const { page, column, client } = tracker;
      const selector = { databaseId: page.items, rowId: page.inA };
      const headers = await tracker.device("E");
      const read = deviceDatabase(app, headers);
      const move = async (project: string) =>
        ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.plain}`, { values: { [column.project]: [project] } }));
      const copy = await collect(read, selector);
      const key = JSON.stringify(["relatedRow", page.items, page.plain]);
      expect(copy.frames.has(key)).toBe(true);
      const part = responsePage(await read("projection", { ...selector, limit: "1" }));
      expect(part.more).toBe(true);
      await move(page.b);
      try {
        const rest = await read("projection", selector, part.cursor);
        expect([rest.statusCode, rest.json().reason]).toEqual([409, "grants_changed"]);
        const { changes } = responsePage(await read("changes", selector, copy.page.cursor));
        expect(changes).toContainEqual({ op: "remove", key });
        expect(JSON.stringify(changes.filter(({ op }) => op === "upsert"))).not.toContain(page.plain);
      } finally {
        await move(page.a);
      }
    });

    it.runIf(on)("the last part of a copy or of changes isn't sent again once a row of it is hidden", async () => {
      const { page, column, client } = tracker;
      const selector = { databaseId: page.items, rowId: page.inA };
      const read = deviceDatabase(app, await tracker.device("E"));
      const write = async (body: object) => ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.plain}`, body));
      let part = responsePage(await read("projection", { ...selector, limit: "4" }));
      let last = part.cursor;
      while (part.more) {
        last = part.cursor;
        part = responsePage(await read("projection", { ...selector, limit: "4" }, last));
      }
      const again = async (mode: "projection" | "changes", cursor: typeof last) => {
        const answer = await read(mode, { ...selector, limit: "4" }, cursor);
        return [answer.statusCode, answer.statusCode === 200 ? responsePage(answer).changes.length : answer.json().reason];
      };
      // An answer that got lost is there to ask for again.
      expect(await again("projection", last)).toEqual([200, part.changes.length]);
      await write({ values: { [column.project]: [page.b] } });
      try {
        expect(await again("projection", last)).toEqual([409, "grants_changed"]);
      } finally {
        await write({ values: { [column.project]: [page.a] } });
      }

      const { page: whole } = await collect(read, selector);
      await write({ title: "Plain item, renamed" });
      const changed = responsePage(await read("changes", selector, whole.cursor)).changes;
      expect(JSON.stringify(changed)).toContain("Plain item, renamed");
      await write({ values: { [column.project]: [page.b] } });
      try {
        expect(await again("changes", whole.cursor)).toEqual([409, "grants_changed"]);
      } finally {
        await write({ title: "Plain item", values: { [column.project]: [page.a] } });
      }
    });

    it.runIf(on)("a copy that is being sent doesn't tell that something hidden changed", async () => {
      const { page, column, client } = tracker;
      const selector = { databaseId: page.items, rowId: page.inA, limit: "1" };
      const write = async (value: number) =>
        ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { values: { [column.estimate]: value } }));
      /** The databases named as changed: before and after the change. */
      const named = async (account: Account) => {
        const read = deviceDatabase(app, await tracker.device(account));
        const first = responsePage(await read("projection", selector));
        const second = responsePage(await read("projection", selector, first.cursor));
        await write(77);
        const third = responsePage(await read("projection", selector, second.cursor));
        await write(1000);
        expect([first.more, second.more, third.more]).toEqual([true, true, true]);
        return [second.staleDependencies, third.staleDependencies];
      };
      for (const account of ["E", "G", "H"] as const) expect(await named(account), account).toEqual([[], []]);
      // The rest of the copy would not fit what they have by then: whoever reads the whole is told.
      expect(await named("T")).toEqual([[], [page.items]]);
    });
  });

  // --- A part of the database, opened as a database (C28.3) ---

  // The item that came from B still has an option of B in it, which is then theirs to know ("Names of options"). For the rest it has none.
  // The history of the item keeps no trace of it: other lines count its changes.
  const areaOfMoved = (area: string | null) => {
    const last = app.db.$client.prepare("SELECT coalesce(max(rowid), 0) FROM row_changes").pluck().get();
    app.db.$client
      .prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', ?) WHERE id = ?")
      .run(tracker.column.area, area, tracker.page.moved);
    app.db.$client.prepare("DELETE FROM row_changes WHERE rowid > ? AND row_id = ?").run(last, tracker.page.moved);
  };
  describe("the part of a database", () => {
  beforeAll(() => areaOfMoved(null));
  afterAll(() => areaOfMoved("of-b"));

  /** Those with a project of the tracker: they open it, with these rows. */
  const opening = ["G", "E", "V", "H"] as const;
  const editing = ["E", "H"] as const;
  const readable = () => [tracker.page.inA, tracker.page.alone, tracker.page.plain, tracker.page.moved];
  const partOf = async (account: Account, query = "") => ok(await searched(tracker, account).get(`/api/databases/${tracker.page.items}${query}`)).database as DatabaseData;
  /** Switched off, what somebody with a part asks for is answered like a database that never was. */
  const unknownTo = async (account: Account, method: string, path: string, body?: unknown) => {
    const answer = await searched(tracker, account).request(method, `/api/databases/${tracker.page.items}${path}`, body);
    const invented = await tracker.client[account].request(method, `/api/databases/${randomUUID()}${path}`, body);
    expect([answer.statusCode, answer.body], `${account}: ${method} ${path}`).toEqual([404, invented.body]);
  };
  const at = (pageId: string, blockId: string) => `?${new URLSearchParams({ page: pageId, block: blockId })}`;
  /** A view on a page, made by the owner. */
  const viewOn = async (pageId: string, blockId: string, config: ViewConfig = {}, type = "table", name = "View") =>
    ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/views`, { name, type, owner: { pageId, blockId }, config })).view.id as string;
  const removeView = async (id: string) => {
    app.db.$client.prepare("DELETE FROM database_views WHERE id = ?").run(id);
  };
  const storedViews = () => app.db.$client.prepare("SELECT count(*) FROM database_views").pluck().get() as number;
  const ownView = async () => (ok(await tracker.client.O.get(`/api/databases/${tracker.page.items}`)).database as DatabaseData).views[0]!.id;

  describe(line("The database with its rows"), () => {
    it.runIf(!on)("is unknown to everybody with a part of it", async () => {
      for (const account of partial) await unknownTo(account, "GET", "");
    });

    it.runIf(on)("holds the rows of their projects, with what these say of other rows left out", async () => {
      const { page, column } = tracker;
      await unknownTo("S", "GET", "");
      for (const account of opening) {
        const data = await partOf(account);
        expect(data.rows.map(({ id }) => id).sort(), account).toEqual(readable().sort());
        expect(data).toMatchObject({ role: "viewer", partial: true });
        const inA = data.rows.find(({ id }) => id === page.inA)!;
        expect(inA.values).toMatchObject({ [column.blockedBy]: [page.plain], [column.project]: [page.a], [column.effort]: { kind: "number", value: 3 } });
        expect(inA.values[column.sprint] ?? []).toEqual([]);
        expect(inA.values[column.parent] ?? []).toEqual([]);
        const changes = (editing as readonly Account[]).includes(account);
        expect(new Set(data.rows.map((row) => roleOfRow(data, row)))).toEqual(new Set([changes ? "editor" : account === "G" ? "commenter" : "viewer"]));
        expect(data.createIn!.sort()).toEqual(account === "E" ? [page.a, page.empty].sort() : account === "H" ? [page.a] : []);
        expect(data.templates.map(({ id }) => id)).toEqual([page.template]);
      }
    });

    it("is whole for whoever reads all of it, and says which rows they may change", async () => {
      const { page, client } = tracker;
      const answer = ok(await client.T.get(`/api/databases/${page.items}`));
      const data = answer.database as DatabaseData;
      const all = (ok(await client.O.get(`/api/databases/${page.items}`)).database as DatabaseData).rows;
      expect(data.rows.map(({ id }) => id)).toEqual(all.map(({ id }) => id));
      expect(data.partial).toBeUndefined();
      expect(answer.presentation).toBeDefined();
      expect(data.rows.filter((row) => roleOfRow(data, row) === "editor").map(({ id }) => id).sort()).toEqual(readable().sort());
      expect(all.some((row) => row.role)).toBe(false);
    });

    it.runIf(on)("loses an item that leaves the project, and is gone when the share ends", async () => {
      const { page, column, client } = tracker;
      const url = `/api/databases/${page.items}`;
      const move = async (project: string) => ok(await client.O.patch(`${url}/rows/${page.moved}`, { values: { [column.project]: [project] } }));
      const { etag } = (await client.V.get(url)).headers;
      await move(page.b);
      try {
        expect((await partOf("V")).rows.map(({ id }) => id)).not.toContain(page.moved);
        expect((await client.V.request("GET", url, undefined, { "if-none-match": etag as string })).statusCode).toBe(200);
      } finally {
        await move(page.a);
      }
      const unknown = (await client.V.get(`/api/databases/${randomUUID()}`)).body;
      app.db.$client.exec("BEGIN");
      try {
        for (const id of [page.a, page.empty]) tracker.unshare("V", id);
        const answer = await client.V.request("GET", url, undefined, { "if-none-match": etag as string });
        expect([answer.statusCode, answer.body]).toEqual([404, unknown]);
      } finally {
        app.db.$client.exec("ROLLBACK");
      }
    });

    it.runIf(on)("has a tag that stays when something hidden changes, and changes with what they get", async () => {
      const { page, column, client } = tracker;
      const view = await viewOn(page.a, "tagged");
      const urls = ["", at(page.a, "tagged")].map((query) => `/api/databases/${page.items}${query}`);
      const tags = async (account: Account) => Promise.all(urls.map(async (url) => (await searched(tracker, account).get(url)).headers.etag));
      const before = await Promise.all(opening.map(tags));
      expect(before.flat().every(Boolean)).toBe(true);
      const rows = `/api/databases/${page.items}/rows`;
      ok(await client.O.patch(`${rows}/${page.inB}`, { title: `${SECRET} item of B, again`, values: { [column.estimate]: 98 } }));
      const added = ok(await client.O.post(rows, { title: `${SECRET} new item`, values: { [column.project]: [page.b] } })).row.id;
      const hiddenView = await viewOn(page.b, "elsewhere", {}, "board", `${SECRET} view`);
      ok(await client.O.patch(`/api/databases/${page.items}/views/${await ownView()}`, { name: `${SECRET} own view` }));
      const project = ok(await client.O.post(`/api/databases/${page.projects}/rows`, { title: `${SECRET} new project` })).row.id;
      // An item of B dragged to the front, and all the others counted anew.
      ok(await client.O.post(`${rows}/${added}/move`, { before: page.inA }));
      app.db.$client.prepare("UPDATE pages SET position = position * 2 + 1 WHERE parent_id IN (?, ?)").run(page.items, page.projects);
      expect(await Promise.all(opening.map(tags))).toEqual(before);
      for (const url of urls) {
        const etag = before[0]![urls.indexOf(url)] as string;
        expect((await client.G.request("GET", url, undefined, { "if-none-match": etag })).statusCode).toBe(304);
      }
      for (const id of [added, project]) ok(await client.O.delete(`/api/pages/${id}/permanent`).then(async (gone) => (gone.statusCode === 200 ? gone : (await client.O.delete(`/api/pages/${id}`), client.O.delete(`/api/pages/${id}/permanent`)))));
      ok(await client.O.patch(`${rows}/${page.inB}`, { title: `${SECRET} item of B`, values: { [column.estimate]: 1000 } }));
      await removeView(hiddenView);
      expect(await Promise.all(opening.map(tags))).toEqual(before);

      // What they do see, and what they may do.
      const changes: Record<string, [() => Promise<unknown> | unknown, () => Promise<unknown> | unknown]> = {
        "a cell": [
          async () => ok(await client.O.patch(`${rows}/${page.inA}`, { values: { [column.estimate]: 6 } })),
          async () => ok(await client.O.patch(`${rows}/${page.inA}`, { values: { [column.estimate]: 5 } })),
        ],
        "their role on the project": [
          () => app.db.$client.prepare("UPDATE page_permissions SET role = 'editor' WHERE page_id = ? AND user_id = ?").run(page.a, tracker.ids.V),
          () => app.db.$client.prepare("UPDATE page_permissions SET role = 'viewer' WHERE page_id = ? AND user_id = ?").run(page.a, tracker.ids.V),
        ],
        "one project less": [() => tracker.unshare("V", page.empty), () => tracker.share("V", page.empty, "viewer")],
      };
      for (const [name, [change, undo]] of Object.entries(changes)) {
        const had = await tags("V");
        await change();
        const now = await tags("V");
        for (const i of urls.keys()) expect(now[i], name).not.toBe(had[i]);
        await undo();
      }
      const had = await tags("V");
      ok(await client.O.patch(`/api/databases/${page.items}/views/${view}`, { name: "Renamed" }));
      const now = await tags("V");
      expect([now[0] === had[0], now[1] === had[1]]).toEqual([true, false]);
      await removeView(view);
    });
  });

  describe(line("Empty shared project"), () => {
    it.runIf(on)("opens with no rows, for somebody whose only project it is", async () => {
      const { page, ids, column } = tracker;
      app.db.$client.exec("BEGIN");
      try {
        for (const account of ["V", "E"] as const) {
          tracker.unshare(account, page.a);
          const data = await partOf(account, at(page.empty, "anywhere"));
          expect(data.rows).toEqual([]);
          expect(data.views).toEqual([expect.objectContaining({ id: "", name: "", type: "table" })]);
          expect(data.views[0]!.config.simpleFilters).toEqual([{ propertyId: column.project, operator: "contains", rowIds: [THIS_PAGE] }]);
          // An editor may choose from what is offered there; a reader has no row that uses anything.
          expect(optionsOf(data.properties, column.area)?.map(({ id }) => id) ?? []).toEqual(account === "E" ? ["everywhere"] : []);
          expect(data.createIn).toEqual(account === "E" ? [page.empty] : []);
          const { total, rows } = ok(await searched(tracker, account).post(`/api/databases/${page.items}/query`, {}));
          expect([total, rows]).toEqual([0, []]);
          tracker.unshare(account, page.empty);
          await unknownTo(account, "GET", at(page.a, "anywhere"));
        }
        expect(getPageRole(app.db, ids.V, page.empty)).toBeNull();
      } finally {
        app.db.$client.exec("ROLLBACK");
      }
    });
    it.runIf(!on)("is a project whose items are unknown", async () => {
      await unknownTo("E", "GET", at(tracker.page.empty, "anywhere"));
    });
  });

  describe(line("Linked view on the project page"), () => {
    it("is unknown to whoever may not open the items, and at a page they can't read", async () => {
      const { page } = tracker;
      for (const account of partial) {
        if (!on || account === "S") await unknownTo(account, "GET", at(page.a, "b1"));
        await unknownTo(account, "GET", at(page.b, "b1"));
      }
    });

    it.runIf(on)("shows this project's items, and stores no view until somebody who may changes one", async () => {
      const { page, column, client } = tracker;
      const stored = storedViews();
      for (const account of [...opening, "T"] as const) {
        // With a role on the whole, and on the page, opening it still stores a view, as ever.
        if (account === "T") expect(storedViews()).toBe(stored);
        // T reads all of it, with names that are hidden from the others.
        const { database: data } = ok(await client[account].get(`/api/databases/${page.items}${at(page.a, "fresh")}`)) as { database: DatabaseData };
        if (account !== "T") await partOf(account, at(page.a, "fresh"));
        expect(data.linked).toEqual({ pageId: page.a, blockId: "fresh", canEditViews: !["G", "V"].includes(account) });
        expect(data.views, account).toHaveLength(1);
        if (account === "T") continue;
        expect(data.views[0]).toMatchObject({ id: "", name: "", type: "table", config: { simpleFilters: [{ propertyId: column.project, operator: "contains", rowIds: [THIS_PAGE] }] } });
        const shown = applyView({ ...data, me: tracker.ids[account], page: page.a }, data.views[0]!.config, new Date());
        expect(shown.map(({ id }) => id).sort()).toEqual(readable().sort());
      }
      app.db.$client.prepare("DELETE FROM database_views WHERE owner_block_id = 'fresh'").run();
      const input = { name: "Board", type: "board", owner: { pageId: page.a, blockId: "fresh" }, config: { groupBy: column.area, simpleFilters: [{ propertyId: column.project, operator: "contains", rowIds: [THIS_PAGE] }] } };
      for (const account of ["G", "V", "S"] as const) await unknownTo(account, "POST", "/views", input);
      const { view } = ok(await searched(tracker, "E").post(`/api/databases/${page.items}/views`, input));
      expect(view).toMatchObject({ name: "Board", type: "board", config: { groupBy: column.area } });
      // Everybody who reads the page has it from now on, whoever made it.
      for (const account of opening) expect((await partOf(account, at(page.a, "fresh"))).views.map(({ id, name }) => [id, name])).toEqual([[view.id, "Board"]]);
      ok(await searched(tracker, "H").patch(`/api/databases/${page.items}/views/${view.id}`, { name: "Ours", config: { ...view.config, sorts: [{ propertyId: column.estimate, direction: "desc" }] } }));
      expect((ok(await client.O.get(`/api/databases/${page.items}${at(page.a, "fresh")}`)).database as DatabaseData).views[0]).toMatchObject({ name: "Ours", config: { sorts: [{ propertyId: column.estimate, direction: "desc" }] } });
      const last = await searched(tracker, "E").delete(`/api/databases/${page.items}/views/${view.id}`);
      expect(last.statusCode).toBe(400);
      const copy = ok(await searched(tracker, "E").post(`/api/databases/${page.items}/views`, { name: "Copy", type: "board", owner: input.owner, duplicateOf: view.id })).view.id;
      ok(await searched(tracker, "E").delete(`/api/databases/${page.items}/views/${copy}`));
      await removeView(view.id);
    });

    it.runIf(on)("is refused in the words of what doesn't exist when a setting names something hidden", async () => {
      const { page, column, client } = tracker;
      const owner = { pageId: page.a, blockId: "refused" };
      const id = await viewOn(page.a, "refused");
      const url = `/api/databases/${page.items}/views`;
      const save = async (config: ViewConfig) => {
        const answers = [
          await searched(tracker, "E").patch(`${url}/${id}`, { config }),
          await searched(tracker, "E").post(url, { name: "New", type: "table", owner, config }),
        ];
        return answers.map(({ statusCode, body }) => `${statusCode} ${body}`);
      };
      const naming = (rowId: string, propertyId = column.project): ViewConfig => ({ filters: [{ propertyId, operator: "contains", rowIds: [rowId] }] });
      for (const [propertyId, ids] of [
        [column.project, [page.b, page.unshared]],
        [column.blockedBy, [page.inB, page.none]],
        [column.sprint, [page.sprint]],
      ] as const)
        for (const hidden of ids) {
          const answers = await save(naming(hidden, propertyId));
          expect(answers).toEqual([expect.stringMatching(/^400 .*unknown_row/), expect.stringMatching(/^400 .*unknown_row/)]);
          expect(answers).toEqual(await save(naming(randomUUID(), propertyId)));
        }
      const column4 = (propertyId: string): ViewConfig => ({ filters: [{ propertyId, operator: "is_empty" }] });
      const onHidden = await save(column4(column.ofB));
      expect(onHidden[0]).toMatch(/^400 .*unknown_property/);
      expect(onHidden).toEqual(await save(column4(randomUUID())));
      for (const propertyId of [column.blockedBy, column.names, column.text])
        expect(await save({ filters: [{ propertyId, operator: "contains", value: "x" }] })).toEqual(Array(2).fill(expect.stringMatching(/^400 .*text_condition/)));
      const count = app.db.$client.prepare("SELECT count(*) FROM database_views WHERE owner_block_id = 'refused'").pluck().get();
      expect(count).toBe(1);
      // What is named by no condition is left out, without a word.
      ok(await searched(tracker, "E").patch(`${url}/${id}`, { config: { groupBy: column.ofB, columns: [{ propertyId: column.ofB, hidden: false }], sorts: [{ propertyId: column.ofB, direction: "asc" }] } }));
      const view = (ok(await client.O.get(`/api/databases/${page.items}${at(page.a, "refused")}`)).database as DatabaseData).views[0]!;
      expect([view.config.groupBy ?? null, view.config.sorts]).toEqual([null, []]);
      await removeView(id);
    });

    it.runIf(on)("keeps what was left out of a view that they save", async () => {
      const { page, column, client } = tracker;
      const stored: ViewConfig = {
        columns: [{ propertyId: column.ofB, hidden: false }, { propertyId: column.estimate, hidden: false }],
        sorts: [{ propertyId: column.ofB, direction: "asc" }, { propertyId: column.estimate, direction: "asc" }],
        calculations: { [column.ofB]: "count_values", [column.estimate]: "sum" },
        groupBy: column.sprint,
        groupOrder: [page.sprint, ""],
        collapsedGroups: [page.sprint],
      };
      const id = await viewOn(page.a, "kept", stored);
      const seen = (await partOf("E", at(page.a, "kept"))).views[0]!.config;
      expect(seen).toMatchObject({ sorts: [{ propertyId: column.estimate, direction: "asc" }], calculations: { [column.estimate]: "sum" }, groupBy: column.sprint, groupOrder: [""] });
      ok(await searched(tracker, "E").patch(`/api/databases/${page.items}/views/${id}`, { config: { ...seen, sorts: [{ propertyId: column.estimate, direction: "desc" }] } }));
      const after = (ok(await client.O.get(`/api/databases/${page.items}${at(page.a, "kept")}`)).database as DatabaseData).views[0]!.config;
      expect(after.sorts).toEqual([{ propertyId: column.ofB, direction: "asc" }, { propertyId: column.estimate, direction: "desc" }]);
      expect(after.columns!.map(({ propertyId }) => propertyId)).toEqual(expect.arrayContaining([column.ofB, column.estimate]));
      expect(after.calculations).toEqual(stored.calculations);
      expect(after.groupOrder!.slice().sort()).toEqual(["", page.sprint].sort());
      expect(after.collapsedGroups).toEqual([page.sprint]);
      await removeView(id);
    });

    it.runIf(on)("can't be changed by them where a public link shows it to visitors", async () => {
      const { page, client } = tracker;
      const id = await viewOn(page.a, "public");
      // One page over both: a link on it shows the items, and so the views of them on the pages of the projects.
      const above = await client.O.createPage(tracker.workspaceId, `${SECRET} page above`);
      const put = app.db.$client.prepare("UPDATE pages SET parent_id = ? WHERE id = ?");
      for (const one of [page.projects, page.items]) put.run(above, one);
      ok(await client.O.put(`/api/pages/${above}/public-link`, { includeSubpages: true }));
      try {
        expect((await partOf("E", at(page.a, "public"))).linked!.canEditViews).toBe(false);
        await unknownTo("E", "PATCH", `/views/${id}`, { name: "Mine" });
        await unknownTo("E", "POST", "/views", { name: "New", type: "table", owner: { pageId: page.a, blockId: "public" } });
      } finally {
        for (const one of [page.projects, page.items]) put.run(null, one);
        ok(await client.O.delete(`/api/pages/${above}/public-link`));
        ok(await client.O.delete(`/api/pages/${above}`));
        ok(await client.O.delete(`/api/pages/${above}/permanent`));
        await removeView(id);
      }
    });
  });

  describe(line("Views: those of the database, conditions naming B, a text condition on a relation, folded and ordered groups"), () => {
    it("are unknown by their id, whatever is asked of them", async () => {
      const { page, column } = tracker;
      const rows = (propertyId: string, rowIds: string[], operator = "contains"): ViewConfig => ({ filters: [{ propertyId, operator, rowIds }] as ViewConfig["filters"] });
      const text = (propertyId: string, operator = "contains"): ViewConfig => ({ filters: [{ propertyId, operator, value: SECRET }] as ViewConfig["filters"] });
      const configs: Record<string, ViewConfig> = {
        "names B": rows(column.project, [page.b]),
        "names A and B": rows(column.project, [page.a, page.b]),
        "leaves B out": rows(column.project, [page.b], "not_contains"),
        "names a hidden item": rows(column.blockedBy, [page.inB]),
        "names a hidden sprint": { simpleFilters: rows(column.sprint, [page.sprint]).filters },
        "a text on a relation": text(column.project),
        "a text on a relation, turned round": text(column.project, "not_contains"),
        "a text on a rollup of titles": text(column.names),
        "a text on a formula that joins them": text(column.text),
        "a column of B": { filters: [{ propertyId: column.ofB, operator: "is_empty" }] },
      };
      const ids = { "the database's own": await ownView() } as Record<string, string>;
      const owners: string[] = [];
      for (const [name, config] of Object.entries(configs)) {
        const block = `closed-${owners.length}`;
        ids[name] = await viewOn(page.a, block, config, "table", `${SECRET} ${name}`);
        owners.push(block);
      }
      ids["on a page they can't read"] = await viewOn(page.b, "of-b", {}, "table", `${SECRET} view of B`);
      const invented: Record<string, unknown[]> = {};
      for (const account of partial)
        for (const [name, id] of Object.entries(ids)) {
          const requests: [string, string, unknown?][] = [
            ["PATCH", `/views/${id}`, { name: "Mine" }],
            ["DELETE", `/views/${id}`],
            ["POST", "/query", { viewId: id }],
            ["GET", `/export?viewId=${id}`],
            ["GET", `/export?viewId=${id}&format=json`],
            ["GET", `/groups?${new URLSearchParams({ property: column.project, viewId: id })}`],
            ["POST", "/views", { name: "Copy", type: "table", owner: { pageId: page.a, blockId: "copy" }, duplicateOf: id }],
          ];
          for (const [i, [method, path, body]] of requests.entries()) {
            const ask = async (named: string) => {
              const answer = await searched(tracker, account).request(method, `/api/databases/${page.items}${path.replace(id, named)}`, body && JSON.parse(JSON.stringify(body).replace(id, named)));
              return [answer.statusCode, answer.body];
            };
            const answer = await ask(id);
            expect(answer[0], `${account}: ${name}: ${method} ${path}`).toBe(404);
            expect(answer, `${account}: ${name}: ${method} ${path}`).toEqual((invented[`${account} ${i}`] ??= await ask(randomUUID())));
          }
          const watching = await searched(tracker, account).put(`/api/views/${id}/watch`, { watching: true });
          expect([watching.statusCode, watching.json().error]).toEqual([404, "not_found"]);
        }
      // Where all views of a place are such, it looks like one where nothing is stored.
      if (on)
        for (const account of opening) {
          const fresh = await partOf(account, at(page.a, "never-used"));
          for (const block of owners) {
            const { views } = await partOf(account, at(page.a, block));
            expect(views, account).toEqual(fresh.views);
          }
          expect(JSON.stringify(await partOf(account, at(page.a, owners[0]!)))).not.toContain("closed-0-");
        }
      for (const [name, id] of Object.entries(ids)) if (name !== "the database's own") await removeView(id);
    }, 20_000);

    it.runIf(on)("name no hidden group in the order of groups, and none that is folded", async () => {
      const { page, column } = tracker;
      const config: ViewConfig = { groupBy: column.project, groupOrder: [page.b, page.a, page.unshared], collapsedGroups: [page.b], subGroupBy: column.area, subGroupOrder: ["of-b", "used"], collapsedSubGroups: ["of-b"] };
      const id = await viewOn(page.a, "groups", config, "board");
      const labels = await viewOn(page.a, "groups", { groupBy: column.labels, groupOrder: ["label-b", "label"], collapsedGroups: ["label-b"] }, "board");
      for (const account of opening) {
        const { views } = await partOf(account, at(page.a, "groups"));
        const of = (viewId: string) => views.find((view) => view.id === viewId)!.config;
        expect(of(id)).toMatchObject({ groupOrder: [page.a], subGroupOrder: ["used"] });
        expect(of(labels)).toMatchObject({ groupOrder: ["label"] });
        // An empty list would say that something was folded.
        for (const one of [id, labels]) expect(Object.keys(of(one)).filter((key) => key.startsWith("collapsed"))).toEqual([]);
        const answer = ok(await searched(tracker, account).get(`/api/databases/${page.items}/groups?${new URLSearchParams({ property: column.project, viewId: id })}`));
        expect(JSON.stringify(answer)).toContain(page.a);
      }
      for (const one of [id, labels]) await removeView(one);
    });
  });

  describe(line("Query and row search"), () => {
    const query = (account: Account, body: object) => searched(tracker, account).post(`/api/databases/${tracker.page.items}/query`, body);
    it.runIf(!on)("is unknown to everybody with a part of it", async () => {
      for (const account of partial) await unknownTo(account, "POST", "/query", {});
    });

    it.runIf(on)("finds and counts the readable rows only", async () => {
      const { page, column } = tracker;
      await unknownTo("S", "POST", "/query", {});
      for (const account of opening) {
        const all = ok(await query(account, {}));
        expect([all.total, all.nextCursor, all.rows.map(({ id }: DatabaseRow) => id).sort()]).toEqual([4, null, readable().sort()]);
        const first = ok(await query(account, { limit: 3 }));
        expect([first.total, first.nextCursor, first.rows.length]).toEqual([4, "3", 3]);
        const rest = ok(await query(account, { limit: 3, cursor: "3" }));
        expect([rest.nextCursor, rest.rows.length]).toEqual([null, 1]);
        const sum = (rows: DatabaseRow[]) => rows.reduce((total, row) => total + Number(row.values[column.estimate] ?? 0), 0);
        expect(sum(all.rows)).toBe(20);
        const found = async (filter: object) => ok(await query(account, { filters: [filter] })).rows.map(({ id }: DatabaseRow) => id).sort();
        expect(await found({ propertyId: column.blockedBy, operator: "contains", value: SECRET })).toEqual([]);
        expect(await found({ propertyId: column.blockedBy, operator: "contains", rowIds: [page.inB] })).toEqual([]);
        expect(await found({ propertyId: column.sprint, operator: "is_not_empty" })).toEqual([]);
        expect(await found({ propertyId: column.parent, operator: "is_not_empty" })).toEqual(await found({ propertyId: column.parent, operator: "contains", rowIds: [page.inA] }));
        for (const operator of ["contains", "not_contains"]) {
          const text = ok(await query(account, { filters: [{ propertyId: column.blockedBy, operator, value: SECRET }] }));
          const other = ok(await query(account, { filters: [{ propertyId: column.blockedBy, operator, value: "never written" }] }));
          expect(text).toEqual(other);
        }
        // A column that is left out is one that doesn't exist, by its id and by its name.
        for (const propertyId of [column.ofB, `${SECRET} column of B`])
          for (const body of [{ filters: [{ propertyId, operator: "is_empty" }] }, { sorts: [{ propertyId, direction: "asc" }] }]) {
            const answer = await tracker.client[account].post(`/api/databases/${page.items}/query`, body);
            expect(answer.statusCode).toBe(400);
            expect(answer.json()).toMatchObject({ error: "unknown_property" });
          }
      }
    });

    it.runIf(on)("tells whether an item waits, and for what, from the readable blockers alone", async () => {
      const { page, client } = tracker;
      const at = `/api/databases/${page.items}`;
      // The column that says whether an item is done: without one, nothing waits.
      const done = ok(await client.O.post(`${at}/properties`, { name: "Done", type: "checkbox" })).property.id as string;
      const tick = async (id: string, value: boolean) => ok(await client.O.patch(`${at}/rows/${id}`, { values: { [done]: value } }));
      const waiting = async (account: Account) => {
        const { rows, total } = ok(await query(account, { filters: [{ propertyId: BLOCKED_FILTER_ID, operator: "checked" }] })) as { rows: DatabaseRow[]; total: number };
        expect(total).toBe(rows.length);
        const { properties, rows: all } = await partOf(account);
        const open = openBlockers(properties, all);
        expect([...open.keys()].sort()).toEqual(rows.map(({ id }) => id).sort());
        return Object.fromEntries([...open].map(([id, blockers]) => [id, blockers.map((row) => row.id)]));
      };
      try {
        for (const account of opening) {
          // Blocked by an item they read and by two hidden ones, and then by hidden ones only.
          expect(await waiting(account), account).toEqual({ [page.inA]: [page.plain], [page.alone]: [page.plain] });
          await tick(page.plain, true);
          expect(await waiting(account), account).toEqual({});
          await tick(page.inB, true);
          expect(await waiting(account), account).toEqual({});
          for (const id of [page.plain, page.inB]) await tick(id, false);
        }
        expect(ok(await client.O.post(`${at}/query`, { filters: [{ propertyId: BLOCKED_FILTER_ID, operator: "checked" }] })).total).toBeGreaterThan(2);
      } finally {
        ok(await client.O.delete(`${at}/properties/${done}`));
      }
    });
  });

  describe(line("Columns, layout, templates, buttons"), () => {
    it.runIf(on)("are those of A and those meant for every project", async () => {
      const { column, page } = tracker;
      for (const account of opening) {
        const { properties, templates, defaultTemplateId } = await partOf(account);
        const ids = properties.map(({ id }) => id);
        expect(ids).toContain(column.estimate);
        expect(ids).not.toContain(column.ofB);
        expect(properties.map(({ position }) => position)).toEqual(properties.map((_, i) => i));
        expect(properties.find(({ id }) => id === column.id)!.config.numberBy).not.toHaveProperty("prefix");
        expect(properties.find(({ id }) => id === column.ofBlockers)?.config.targetPropertyId).toBeUndefined();
        expect([templates.map(({ id }) => id), defaultTemplateId]).toEqual([[page.template], null]);
      }
    });
    it("has no layout for the database as a whole, and nobody with a part changes any of it", async () => {
      for (const account of partial) {
        await unknownTo(account, "GET", "/presentation");
        await unknownTo(account, "PUT", "/presentation", { baseVersion: 0, document: null });
        await unknownTo(account, "POST", "/templates", {});
      }
    });
  });

  describe(line("Names of options"), () => {
    it.runIf(!on)("come with the rows they may read, one by one", async () => {
      for (const account of partial) await unknownTo(account, "GET", "/properties");
    });
    it.runIf(on)("are those that a readable row uses, and for an editor those offered in their projects", async () => {
      const { column } = tracker;
      const used = { G: false, V: false, E: true, H: true };
      for (const account of opening) {
        const { properties } = await partOf(account);
        const areas = optionsOf(properties, column.area).map(({ id }) => id);
        expect(areas, account).toEqual(used[account] ? ["everywhere", "of-a", "used"] : ["used"]);
        expect(optionsOf(properties, column.labels).map(({ id }) => id)).toEqual(["label"]);
      }
    });
    it.runIf(on)("hold one that came along with an item from another project, as long as the item uses it", async () => {
      const { column, page } = tracker;
      areaOfMoved("of-b");
      try {
        for (const account of opening) {
          const { properties } = ok(await tracker.client[account].get(`/api/databases/${page.items}`)).database as DatabaseData;
          const option = optionsOf(properties, column.area).find(({ id }) => id === "of-b");
          expect(option, account).toEqual({ id: "of-b", name: `${SECRET} option of B`, color: "gray" });
        }
      } finally {
        areaOfMoved(null);
      }
    });
    it.runIf(on)("are left out of a condition's answer like one that never was", async () => {
      const { column, page, client } = tracker;
      const found = async (value: string) => {
        const answer = await client.V.post(`/api/databases/${page.items}/query`, { filters: [{ propertyId: column.area, operator: "is", value }] });
        return [answer.statusCode, answer.body.replaceAll(value, "…")];
      };
      expect(await found("of-b")).toEqual(await found("invented"));
      expect(await found(`${SECRET} option of B`)).toEqual(await found("An invented option"));
    });
  });

  describe(line("The tag (ETag) of a database that links to the tracker"), () => {
    it.runIf(on)("stays when a hidden item changes, and changes with a readable one", async () => {
      const { page, column, client } = tracker;
      const tag = async (account: Account) => (await searched(tracker, account).get(`/api/databases/${page.reports}`)).headers.etag;
      const rows = `/api/databases/${page.items}/rows`;
      for (const account of ["G", "E"] as const) {
        const before = await tag(account);
        ok(await client.O.patch(`${rows}/${page.inB}`, { title: `${SECRET} item, renamed`, values: { [column.estimate]: 7 } }));
        expect(await tag(account)).toBe(before);
        ok(await client.O.patch(`${rows}/${page.plain}`, { values: { [column.estimate]: 4 } }));
        expect(await tag(account)).not.toBe(before);
        ok(await client.O.patch(`${rows}/${page.plain}`, { values: { [column.estimate]: 3 } }));
        ok(await client.O.patch(`${rows}/${page.inB}`, { title: `${SECRET} item of B`, values: { [column.estimate]: 1000 } }));
      }
    });
    it.runIf(!on)("is the same for everybody without a part", async () => {
      const { page, column, client } = tracker;
      const tag = async () => (await client.E.get(`/api/databases/${page.reports}`)).headers.etag;
      const before = await tag();
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { values: { [column.estimate]: 7 } }));
      expect(await tag()).toBe(before);
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { values: { [column.estimate]: 1000 } }));
    });
  });

  describe(line("A rollup elsewhere that shows a column of the tracker that is left out"), () => {
    it("names no column that its reader doesn't get", async () => {
      const { page, column, client } = tracker;
      const { properties } = ok(await client.O.get(`/api/databases/${page.reports}`)).database as DatabaseData;
      const relationPropertyId = byName(properties, "Items")!.id;
      const config = { relationPropertyId, targetPropertyId: column.ofB, rollupFunction: "count_all" };
      const id = ok(await client.O.post(`/api/databases/${page.reports}/properties`, { name: "Count", type: "rollup", config })).property.id;
      try {
        for (const account of ["G", "E"] as const) {
          for (const path of ["", "/properties", `/rows/${page.report}`]) {
            const answer = ok(await (on ? searched(tracker, account) : client[account]).get(`/api/databases/${page.reports}${path}`));
            const sent = (answer.database ?? answer).properties as DatabaseProperty[];
            expect(sent.find((property) => property.id === id), `${account} ${path}`).toBeDefined();
          }
          if (on) ok(await searched(tracker, account).post(`/api/databases/${page.reports}/query`, {}));
        }
        // Saved without it, by an editor who wasn't told, it stays.
        if (on) ok(await client.E.patch(`/api/databases/${page.reports}/properties/${id}`, { name: "Counted", config: { relationPropertyId, rollupFunction: "count_values" } }));
        const whole = ok(await client.O.get(`/api/databases/${page.reports}/properties`)).properties as DatabaseProperty[];
        expect(whole.find((property) => property.id === id)!.config.targetPropertyId).toBe(column.ofB);
      } finally {
        ok(await client.O.delete(`/api/databases/${page.reports}/properties/${id}`));
      }
    });
  });

  describe(line("Charts, calendar, timeline, calendar feed"), () => {
    const lines = (body: string) => body.replace(/\r\n /g, "").split("\r\n");
    const events = async (path: string) => {
      const answer = await app.inject({ method: "GET", url: path });
      withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, path);
      return lines(answer.body).filter((one) => one.startsWith("SUMMARY:")).map((one) => one.slice(8)).sort();
    };
    /** A date column with a day in every item, for the length of a test. */
    async function dated(body: (due: string) => Promise<void>) {
      const { page, client } = tracker;
      const at = `/api/databases/${page.items}`;
      const due = ok(await client.O.post(`${at}/properties`, { name: "Due", type: "date" })).property.id as string;
      const before = app.db.$client.prepare("SELECT content_json FROM pages WHERE id = ?").pluck().get(page.a);
      try {
        for (const id of [...readable(), page.inB, page.none, page.two]) ok(await client.O.patch(`${at}/rows/${id}`, { values: { [due]: { start: "2027-02-03", end: null } } }));
        await body(due);
      } finally {
        app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(before, page.a);
        ok(await client.O.delete(`${at}/properties/${due}`));
      }
    }
    const withCalendar = (due: string) =>
      app.db
        .update(pages)
        .set({ contentJson: { type: "doc", content: [{ type: "calendarBlock", attrs: { id: "cal", sources: [{ databaseId: tracker.page.items, propertyId: due, color: "blue" }] } }] } })
        .where(eq(pages.id, tracker.page.a))
        .run();

    it("a feed holds the items they may read, and loses them as soon as the share ends", () =>
      dated(async (due) => {
        withCalendar(due);
        const path = async (account: Account) => new URL(ok(await searched(tracker, account).post(`/api/calendar-feeds/${tracker.page.a}/cal`)).feed.url).pathname;
        const titles = ["Item moved to A", "Item of A", "Item shared alone", "Plain item"];
        for (const account of opening) expect(await events(await path(account)), account).toEqual(on ? titles : []);
        expect((await searched(tracker, "S").post(`/api/calendar-feeds/${tracker.page.a}/cal`)).statusCode).toBe(404);
        // V keeps the page with the calendar, through another share, and no project: it is gone with all it held.
        const feed = await path("V");
        if (on) expect((await app.inject({ method: "GET", url: feed })).headers["cache-control"]).toContain("no-store");
        app.db.$client.exec("BEGIN");
        try {
          tracker.unshare("V", tracker.page.a);
          expect((await app.inject({ method: "GET", url: feed })).statusCode).toBe(404);
        } finally {
          app.db.$client.exec("ROLLBACK");
        }
        ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${tracker.page.plain}`, { values: { [tracker.column.project]: [tracker.page.b] } }));
        expect(await events(feed)).toEqual(on ? titles.slice(0, 3) : []);
        ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${tracker.page.plain}`, { values: { [tracker.column.project]: [tracker.page.a] } }));
      }));

    it.runIf(on)("a calendar, a timeline and a chart have no more to draw from than the readable rows", () =>
      dated(async (due) => {
        const { page, column } = tracker;
        const ids = [
          await viewOn(page.a, "drawn", { dateProperty: due }, "calendar"),
          await viewOn(page.a, "drawn", { dateProperty: due, groupBy: column.sprint }, "timeline"),
          await viewOn(page.a, "drawn", { groupBy: column.area }, "list"),
          await viewOn(page.a, "drawn", { groupBy: column.sprint, calculations: { [column.estimate]: "sum" } }, "board"),
        ];
        for (const account of opening) {
          const data = await partOf(account, at(page.a, "drawn"));
          expect(data.views.map(({ type }) => type)).toEqual(["calendar", "timeline", "list", "board"]);
          expect(data.rows.map((row) => row.values[due])).toEqual(Array(4).fill({ start: "2027-02-03", end: null }));
          const [, timeline, list, board] = data.views;
          // One group: without a sprint. That there is a sprint for some isn't said.
          for (const view of [timeline!, board!]) expect(groupRows(data.properties.find(({ id }) => id === view.config.groupBy)!, data.rows, data).filter(({ rows }) => rows.length).map(({ key }) => key)).toEqual([""]);
          const areas = groupRows(data.properties.find(({ id }) => id === list!.config.groupBy)!, data.rows, data);
          expect(Object.fromEntries(areas.filter(({ rows }) => rows.length).map(({ key, rows }) => [key, rows.length]))).toEqual({ used: 3, "": 1 });
        }
        for (const id of ids) await removeView(id);
      }));
  });

  describe(line("Export as CSV and ZIP"), () => {
    it.runIf(!on)("is unknown to everybody with a part of it", async () => {
      for (const account of partial) for (const format of ["csv", "json"]) await unknownTo(account, "GET", `/export?format=${format}`);
    });

    it.runIf(on)("writes the readable rows, as a view shows them", async () => {
      const { page, column } = tracker;
      for (const format of ["csv", "json"]) await unknownTo("S", "GET", `/export?format=${format}`);
      const id = await viewOn(page.a, "exported", { sorts: [{ propertyId: column.estimate, direction: "desc" }], filters: [{ propertyId: column.estimate, operator: "gt", value: 4 }] });
      for (const account of opening) {
        const read = async (query: string) => (await searched(tracker, account).get(`/api/databases/${page.items}/export?${query}`)).body;
        const csv = await read("");
        for (const title of ["Item of A", "Item shared alone", "Plain item", "Item moved to A"]) expect(csv).toContain(title);
        expect(csv.trim().split("\n")).toHaveLength(5);
        const ofView = JSON.parse(await read(`viewId=${id}&format=json`));
        const titles = (exported: { rows: { id: string }[] }) => exported.rows.map(({ id }) => id);
        expect(titles(ofView)[0]).toBe(page.moved);
        expect(titles(ofView).sort()).toEqual([page.moved, page.inA, page.alone].sort());
        // Where nothing is stored yet, the place says what is written. H has no share of the empty project.
        for (const [place, count] of [[page.empty, 0], [page.a, 4]] as const) if (account !== "H" || place === page.a) expect(titles(JSON.parse(await read(`format=json&${at(place, "nothing").slice(1)}`)))).toHaveLength(count);
      }
      await removeView(id);
    });

    it("a ZIP with a page and a database that link to the items finishes, and is refused if the share ended meanwhile", async () => {
      const { page, ids, workspaceId } = tracker;
      for (const account of ["G", "E"] as const)
        for (const id of [page.a, page.reports, page.inA]) {
          const answer = await searched(tracker, account).get(`/api/pages/${id}/export`);
          expect(answer.statusCode, answer.body).toBe(200);
          const files = await unzip(answer.rawPayload);
          for (const [name, text] of Object.entries(files)) withoutTrace(tracker, `${name}\n${text}`, `${account}: ${name}`);
          if (id === page.reports) expect(Object.keys(files).sort()).toEqual(["Reports.csv", "Reports.json", "Reports/Report about nothing.md", "Reports/Report.md"]);
          if (id === page.reports) expect(files["Reports.csv"]!.includes("Plain item")).toBe(on);
        }
      expect(workspaceId).toBeTruthy();
      const write = (meanwhile: () => void) =>
        exportPagesZip(app.db, { dataDir: app.config.dataDir, appUrl: app.config.appUrl }, ids.E, [getPageMeta(app.db, page.reports)!], async (read) => {
          const result = computingOutside(read);
          meanwhile();
          return result;
        });
      // Switched off, nothing of the items is read for them, and so nothing can end.
      if (!on) return;
      const { stream } = await write(() => {});
      stream.resume();
      app.db.$client.exec("SAVEPOINT ended");
      try {
        // They still read one item of A, shared alone: another part of the database than the one that was read.
        await expect(write(() => tracker.unshare("E", page.a))).rejects.toMatchObject({ statusCode: 404 });
      } finally {
        app.db.$client.exec("ROLLBACK TO ended; RELEASE ended");
      }
    });
  });

  describe(line("Public view whose author has no role on the database any more"), () => {
    it("shows nothing, also when a part of the rows is left to them, and shows it again once somebody with a role saves the settings", async () => {
      const { page, client, ids } = tracker;
      app.db.$client.prepare("UPDATE page_permissions SET role = 'full' WHERE page_id = ? AND user_id = ?").run(page.items, ids.T);
      const { token } = ok(await client.T.put(`/api/pages/${page.items}/public-link`, {})).link;
      const url = `/api/public/${token}/databases/${page.items}`;
      const visitor = async (path: string) => app.inject({ method: "GET", url: path });
      const rows = async () => (ok(await visitor(url)).database as DatabaseData).rows.length;
      try {
        expect(await rows()).toBeGreaterThan(4);
        tracker.unshare("T", page.items);
        // T keeps what they have on A: these items are still theirs to read.
        expect(getPageRole(app.db, ids.T, page.inA)).toBe("editor");
        const answer = await visitor(url);
        expect(ok(answer).database).toMatchObject({ rows: [], views: [], related: {} });
        withoutTrace(tracker, answer.body, "the public view");
        for (const id of [page.inA, page.inB]) expect((await visitor(`/api/public/${token}/pages/${id}`)).statusCode).toBe(404);
        expect(ok(await client.O.put(`/api/pages/${page.items}/public-link`, {})).link.token).toBe(token);
        expect(await rows()).toBeGreaterThan(4);
      } finally {
        ok(await client.O.delete(`/api/pages/${page.items}/public-link`));
        tracker.unshare("T", page.items);
        tracker.share("T", page.items, "viewer");
      }
    });
  });

  describe(line("Public link and form"), () => {
    it("of the project page shows visitors nothing of the items that its author reads through the project", async () => {
      const { page, client, ids } = tracker;
      app.db.$client.prepare("UPDATE page_permissions SET role = 'full' WHERE page_id = ? AND user_id = ?").run(page.a, ids.E);
      const before = app.db.$client.prepare("SELECT content_json FROM pages WHERE id = ?").pluck().get(page.a);
      const id = await viewOn(page.a, "shown");
      app.db.update(pages).set({ contentJson: { type: "doc", content: [{ type: "databaseLink", attrs: { databaseId: page.items, blockId: "shown", id: "shown" } }] } }).where(eq(pages.id, page.a)).run();
      try {
        const { token } = ok(await client.E.put(`/api/pages/${page.a}/public-link`, { includeSubpages: true })).link;
        const visitor = async (path: string) => {
          const answer = await app.inject({ method: "GET", url: `/api/public/${token}${path}` });
          withoutTrace(tracker, answer.body, path);
          return answer;
        };
        expect((await visitor("")).statusCode).toBe(200);
        for (const path of [`/databases/${page.items}`, `/databases/${page.items}?${new URLSearchParams({ page: page.a, block: "shown" })}`]) {
          const answer = await visitor(path);
          if (answer.statusCode !== 404) expect(answer.json().database).toMatchObject({ rows: [], views: [] });
          for (const title of ["Item of A", "Plain item"]) expect(answer.body).not.toContain(title);
        }
        for (const item of [page.inA, page.alone, page.below, page.inB]) expect((await visitor(`/pages/${item}`)).statusCode).toBe(404);
        // Nor does anybody publish an item through its project.
        for (const account of partial) {
          const [hidden, invented] = [page.inB, randomUUID()].map((id) => searched(tracker, account).put(`/api/pages/${id}/public-link`, {}));
          expect([(await hidden)!.statusCode, (await hidden)!.body], account).toEqual([(await invented)!.statusCode, (await invented)!.body]);
        }
      } finally {
        await client.O.delete(`/api/pages/${page.a}/public-link`);
        app.db.$client.prepare("UPDATE page_permissions SET role = 'editor' WHERE page_id = ? AND user_id = ?").run(page.a, ids.E);
        app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(before, page.a);
        await removeView(id);
      }
    });

    it("a form adds no row to the items for an author who has only a part of them", async () => {
      const { page, client } = tracker;
      const before = app.db.$client.prepare("SELECT content_json FROM pages WHERE id = ?").pluck().get(page.a);
      const make = (databaseId: string) => {
        const config = { label: "Send", color: "gray", form: { title: "Form", fields: [{ id: "name", label: "Name", type: "text", required: false }] }, steps: [{ type: "add_row", databaseId, values: {} }] };
        app.db.update(pages).set({ contentJson: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "form", config } }] } }).where(eq(pages.id, page.a)).run();
        return { pageId: page.a, blockId: "form", publish: config };
      };
      try {
        const answer = await searched(tracker, "E").put("/api/buttons/public-link", make(page.items));
        const invented = await client.E.put("/api/buttons/public-link", make(randomUUID()));
        expect(answer.statusCode).toBeGreaterThanOrEqual(400);
        expect([answer.statusCode, answer.body]).toEqual([invented.statusCode, invented.body]);
      } finally {
        app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(before, page.a);
      }
    });
  });

  describe(line("Settings of a button column that name a hidden project"), () => {
    it.runIf(on)("come without the steps, for whoever has a part of the database", async () => {
      const { page, column, client } = tracker;
      const at = `/api/databases/${page.items}`;
      const steps = [{ type: "update_row", values: { [column.project]: page.b, [column.ofB]: SECRET } }, { type: "webhook", url: `https://example.test/${SECRET}` }];
      const id = ok(await client.O.post(`${at}/properties`, { name: "Move", type: "button", config: { button: { label: "Move it", color: "blue", steps } } })).property.id;
      try {
        const button = (properties: DatabaseProperty[]) => properties.find((property) => property.id === id)?.config.button;
        const expected = expect.objectContaining({ label: "Move it", color: "blue", steps: [], runs: true });
        for (const account of opening) {
          expect(button((await partOf(account)).properties), account).toEqual(expected);
          expect(button(ok(await searched(tracker, account).get(`${at}/rows/${page.inA}`)).properties)).toEqual(expected);
          expect(button(ok(await searched(tracker, account).post(`${at}/query`, {})).properties)).toEqual(expected);
        }
        expect(button(ok(await searched(tracker, "S").get(`${at}/rows/${page.alone}`)).properties)).toEqual(expected);
        expect(button(ok(await client.T.get(at)).database.properties)!.steps).toHaveLength(2);
      } finally {
        ok(await client.O.delete(`${at}/properties/${id}`));
      }
    });
  });
  });

  describe("everything else is closed", () => {
    /** Every route that asks `requireDatabase`, with what somebody with the whole database could send. */
    const routes = (
      databaseId: string,
      row = tracker.page.inA,
      column = tracker.column.estimate,
      counted = tracker.column.id,
    ): Record<string, [url: string, body?: unknown]> => {
      const at = `/api/databases/${databaseId}`;
      return {
        "GET /api/databases/:id": [at],
        "POST /api/databases/:id/query": [`${at}/query`, {}],
        "GET /api/databases/:id/properties": [`${at}/properties`],
        "POST /api/databases/:id/properties": [`${at}/properties`, { name: "New", type: "text" }],
        "PATCH /api/databases/:id/properties/:propId": [`${at}/properties/${column}`, { name: "Renamed" }],
        "PUT /api/databases/:id/properties/:propId/meaning": [`${at}/properties/${column}/meaning`, { meaning: [] }],
        "GET /api/databases/:id/properties/:propId/numbering": [`${at}/properties/${counted}/numbering`],
        "DELETE /api/databases/:id/properties/:propId": [`${at}/properties/${column}`],
        "PUT /api/databases/:id/structure": [`${at}/structure`, { subItems: true }],
        "PUT /api/databases/:id/task-columns": [`${at}/task-columns`, { status: null, assignee: null, due: null }],
        "POST /api/databases/:id/rows": [`${at}/rows`, { title: "New" }],
        "POST /api/databases/:id/rows/:rowId/duplicate": [`${at}/rows/${row}/duplicate`, {}],
        "POST /api/databases/:id/rows/:rowId/move": [`${at}/rows/${row}/move`, { after: null }],
        "PUT /api/databases/:id/rows/:rowId/earlier-history": [`${at}/rows/${row}/earlier-history`, {}],
        "POST /api/databases/:id/templates": [`${at}/templates`, {}],
        "PUT /api/databases/:id/default-template": [`${at}/default-template`, { templateId: null }],
        "GET /api/databases/:id/access-column": [`${at}/access-column`],
        "PUT /api/databases/:id/access-column": [`${at}/access-column`, { propertyId: null }],
        "GET /api/databases/:id/presentation": [`${at}/presentation`],
        "PUT /api/databases/:id/presentation": [`${at}/presentation`, { baseVersion: 0, document: null }],
        "POST /api/databases/:id/presentation/preview": [`${at}/presentation/preview`, { document: { format: 1, layouts: [], properties: {} } }],
        "POST /api/databases/:id/views": [`${at}/views`, { name: "New", type: "table" }],
        "PATCH /api/databases/:id/views/:viewId": [`${at}/views/any`, { name: "Renamed" }],
        "DELETE /api/databases/:id/views/:viewId": [`${at}/views/any`],
        "GET /api/databases/:id/export": [`${at}/export`],
        "POST /api/databases/:id/import": [`${at}/import`, { csv: "Name\nNew", createColumns: false }],
        "POST /api/databases/:id/import/keys": [`${at}/import/keys`, { csv: "Name,ID\nNew,WEB-1", createColumns: false }],
        "GET /api/databases/:id/automations": [`${at}/automations`],
        "POST /api/databases/:id/automations": [`${at}/automations`, { trigger: { type: "row_added" }, steps: [{ type: "update_row", values: {} }] }],
      };
    };

    /** Those the iPad app asks as they are (mobile/parity/content-admin). */
    const onDevices = new Set([
      "POST /api/databases/:id/import",
      "POST /api/databases/:id/import/keys",
      "POST /api/databases/:id/presentation/preview",
      "GET /api/databases/:id/properties/:propId/numbering",
      "PUT /api/databases/:id/properties/:propId/meaning",
      "PUT /api/databases/:id/structure",
    ]);

    it("answers every route about the database like one that doesn't exist", async () => {
      // Those about single rows ask for the rights on each row.
      const single = [
        "GET /api/databases/:id/rows/:rowId",
        "GET /api/databases/:id/rows/:rowId/people",
        "PATCH /api/databases/:id/rows/:rowId",
        "POST /api/databases/:id/rows/bulk",
        "POST /api/databases/:id/rows/delete",
        "GET /api/databases/:id/rows/search",
        "GET /api/databases/:id/groups",
      ];
      expect(Object.keys(routes("x")).concat(single).sort()).toEqual([...registered].filter((route) => route.includes(" /api/databases/:id")).sort());
      const unknown = Object.values(routes(randomUUID()));
      // With a project, these are answered from the part it gives: see "The database with its rows" and the lines after it.
      const forMakers = ["POST /api/databases/:id/rows", "POST /api/databases/:id/rows/:rowId/duplicate", "POST /api/databases/:id/rows/:rowId/move"];
      const opened = ["GET /api/databases/:id", "POST /api/databases/:id/query", "GET /api/databases/:id/export"];
      for (const account of partial)
        for (const [i, [route, [url, body]]] of Object.entries(routes(tracker.page.items)).entries()) {
          if (on && account !== "S" && opened.includes(route)) continue;
          if (on && (account === "E" || account === "H") && forMakers.includes(route)) continue;
          const method = route.split(" ")[0]!;
          const answer = await searched(tracker, account).request(method, url, body);
          const invented = await tracker.client[account].request(method, unknown[i]![0], unknown[i]![1]);
          expect([answer.statusCode, answer.body], `${account}: ${route}`).toEqual([404, invented.body]);
          if (!onDevices.has(route)) continue;
          const payload = body === undefined ? {} : { payload: body as object };
          const headers = { ...(await tracker.device(account)), "idempotency-key": timeOrderedId(), "x-nibloft-generation": mobileGeneration(app.db) };
          const device = await app.inject({ method: method as "GET", url, headers, ...payload });
          expect([device.statusCode, device.body], `${account}'s device: ${route}`).toEqual([404, invented.body]);
        }
    });

    it("refuses a device's command that says what a column means like one for a column that never was", async () => {
      const { page, column, client } = tracker;
      const before = ok(await client.O.get(`/api/databases/${page.items}`)).database.properties;
      for (const account of partial) {
        const headers = await tracker.device(account);
        const { incarnation } = ok(await app.inject({ method: "GET", url: "/api/mobile/v1/catalog/snapshot", headers })).watermark;
        const answers = [];
        for (const [databaseId, id] of [
          [page.items, column.estimate],
          [randomUUID(), randomUUID()],
        ]) {
          const payload = { id, databaseId, meaning: ["task.status"] };
          const command = { id: timeOrderedId(), type: "property.setMeaning", dependsOn: [], base: { property: `0.0.${"0".repeat(64)}.${"0".repeat(64)}` }, payload };
          const answer = await app.inject({ method: "POST", url: "/api/mobile/v1/commands", headers, payload: { incarnation, commands: [command] } });
          answers.push(`${answer.statusCode} ${answer.body.replaceAll(command.id, "…")}`);
        }
        expect(answers[0], account).toMatch(/"outcome":"refused"/);
        expect(answers[0], account).toBe(answers[1]);
      }
      expect(ok(await client.O.get(`/api/databases/${page.items}`)).database.properties).toEqual(before);
    });

    it("says nothing of the order by hand: a place beside a hidden row is refused like one beside a row that never was", async () => {
      const { page, column, client } = tracker;
      const before = ok(await client.O.get(`/api/databases/${page.items}`)).database.rows.map(({ id }: { id: string }) => id);
      for (const account of partial) {
        const answers = new Set<string>();
        // Whoever may make items may order them, beside those they read: see project-leaks-writes.test.ts.
        const orders = on && (account === "E" || account === "H");
        for (const row of [page.inA, page.alone])
          for (const target of [...(orders ? [] : [page.plain, null]), page.inB, page.two, page.template, randomUUID()])
            for (const place of target ? [{ after: target }, { before: target }] : [{ after: null }])
              for (const values of [{}, { [column.estimate]: 1 }]) {
                const answer = await searched(tracker, account).patch(`/api/databases/${page.items}/rows/${row}`, { values, ...place });
                answers.add(`${answer.statusCode} ${answer.body}`);
              }
        expect([...answers], account).toEqual([expect.stringMatching(orders ? /^400 .*"unknown_place"/ : /^404 /)]);
      }
      // Nor can one tell from a move of a hidden row between two that they see.
      const seen = async () => (await searched(tracker, "G").get(`/api/databases/${page.items}/rows/${page.inA}`)).body;
      const shown = await seen();
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { after: page.inA }));
      expect(await seen()).toBe(shown);
      const at = before.indexOf(page.inB);
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { after: before[at - 1] ?? null }));
      expect(ok(await client.O.get(`/api/databases/${page.items}`)).database.rows.map(({ id }: { id: string }) => id)).toEqual(before);
    });

    it("does answer them for the owner", async () => {
      // On a database of its own: nothing above was unknown for another reason.
      const { client, page } = tracker;
      const { workspaceId } = ok(await client.O.get(`/api/pages/${page.items}`)).page;
      const made = ok(await client.O.post("/api/databases", { workspaceId, title: `${SECRET} copy` })).database as DatabaseData;
      const property = ok(await client.O.post(`/api/databases/${made.id}/properties`, { name: "Number", type: "number" })).property.id;
      const row = ok(await client.O.post(`/api/databases/${made.id}/rows`, { title: "Row" })).row.id;
      const project = ok(
        await client.O.post(`/api/databases/${made.id}/properties`, { name: "Project", type: "relation", config: { databaseId: page.projects } }),
      ).property.id;
      const counted = ok(await client.O.post(`/api/databases/${made.id}/properties`, { name: "ID", type: "unique_id" })).property.id;
      const { numberBy } = ok(await client.O.get(`/api/databases/${page.items}/properties`)).properties.find(
        ({ id }: DatabaseProperty) => id === tracker.column.id,
      ).config;
      const meaning = { numberBy: { relationPropertyId: project, keyPropertyId: numberBy.keyPropertyId } };
      ok(await client.O.put(`/api/databases/${made.id}/properties/${counted}/meaning`, meaning));
      for (const [route, [url, body]] of Object.entries(routes(made.id, row, property, counted))) {
        // Those that come with the switch.
        if (/\/(earlier-history|access-column)$/.test(route)) usePartialDatabases();
        const answer = await client.O.request(route.split(" ")[0]!, url.replace("/views/any", `/views/${made.views[0]!.id}`), body);
        usePartialDatabases(on);
        // The last view of a database can't be deleted; anything but "not found" will do.
        expect(answer.statusCode, `${route}: ${answer.body}`).not.toBe(404);
        if (!route.startsWith("DELETE /api/databases/:id/views")) expect(answer.statusCode, `${route}: ${answer.body}`).toBeLessThan(300);
      }
    });

    it("answers the iPad's copy of the database the same way", async () => {
      // What is in the copy of somebody with a project is in project-leaks-copy.test.ts.
      for (const account of on ? (["S"] as const) : partial) {
        const read = deviceDatabase(app, await tracker.device(account));
        const [answer, unknown] = [await read("projection", { databaseId: tracker.page.items }), await read("projection", { databaseId: randomUUID() })];
        expect([answer.statusCode, answer.json().error, answer.json().message]).toEqual([404, unknown.json().error, unknown.json().message]);
      }
    });
  });

  it("doesn't tell an iPad that asks all the time how often something hidden changed", async () => {
    const { page, column, client } = tracker;
    const rows = `/api/databases/${page.items}/rows`;
    const read = deviceDatabase(app, await tracker.device("V"));
    // An item they have, by itself. A device may have 40 answers a minute worked out, so the last ones would be refused.
    const selector = { databaseId: page.items, rowId: page.inA };
    const { page: copy } = await collect(read, selector);
    const idle = await read("changes", selector, copy.cursor);
    expect(responsePage(idle)).toMatchObject({ changes: [], cursor: copy.cursor });
    /** Without the place in the journal, which counts for the whole server. */
    const told = ({ statusCode, body }: LightMyRequestResponse) => {
      const { watermark, ...rest } = JSON.parse(body);
      return [statusCode, watermark !== undefined, rest];
    };
    const write = async (id: string, body: object) => ok(await client.O.patch(`${rows}/${id}`, body));
    try {
      for (let i = 0; i < 45; i++) {
        await write(page.inB, { values: { [column.estimate]: i } });
        expect(told(await read("changes", selector, copy.cursor)), `change ${i}`).toEqual(told(idle));
      }
      // What they do see still arrives.
      await write(page.inA, { values: { [column.estimate]: 6 } });
      const { changes } = responsePage(await read("changes", selector, copy.cursor));
      expect(changes).toContainEqual(expect.objectContaining({ op: "upsert", key: JSON.stringify(["row", page.inA]) }));
    } finally {
      await write(page.inB, { values: { [column.estimate]: 1000 } });
    }
  });

  it("still tells an iPad that asks all the time of a new name of a column that it has, and of nothing else", async () => {
    const { page, column, client } = tracker;
    const path = `/api/databases/${page.items}/properties/${column.estimate}`;
    const { name } = byName(ok(await client.O.get(`/api/databases/${page.items}/properties`)).properties, "Estimate")!;
    // They read a part of the items: one item, or through the reports, which they read whole.
    const read = deviceDatabase(app, await tracker.device("G"));
    const names = (frames: Iterable<MobileDatabaseFrame>) =>
      [...frames].flatMap((frame) => (frame.type === "schema" || frame.type === "relatedSchema" ? frame.properties : [])).filter(({ id }) => id === column.estimate).map(({ name }) => name);
    for (const selector of [{ databaseId: page.items, rowId: page.inA }, ...(on ? [{ databaseId: page.reports }] : [])] as Record<string, string>[]) {
      const copy = await collect(read, selector);
      expect(new Set(names(copy.frames.values()))).toEqual(new Set([name]));
      const idle = responsePage(await read("changes", selector, copy.page.cursor));
      expect(idle.changes).toEqual([]);
      try {
        ok(await client.O.patch(path, { name: "Renamed" }));
        const { changes } = responsePage(await read("changes", selector, copy.page.cursor));
        expect(new Set(names(changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : []))))).toEqual(new Set(["Renamed"]));
      } finally {
        ok(await client.O.patch(path, { name }));
      }
    }
  });

  it("answers the same after something hidden was changed, added or deleted", async () => {
    const { page, column, client } = tracker;
    const currentKey = (id: string) =>
      app.db.$client.prepare("SELECT key FROM item_keys WHERE property_id = ? AND page_id = ? AND current = 1").pluck().get(column.id, id) as string;
    const places = [
      `/api/pages/${page.inA}`,
      `/api/pages/${page.inA}/activity`,
      `/api/databases/${page.items}/rows/${page.inA}`,
      `/api/databases/${page.items}/rows/${page.plain}`,
      `/api/databases/${page.items}/presentation?row=${page.inA}`,
      `/api/databases/${page.items}`,
      // By key: an item they read, then one they don't, and the key its project would give next.
      ...[page.inA, page.inB].map((id) => `/api/items/by-key/${currentKey(id)}`),
      `/api/items/by-key/${SECRET}B-999`,
      `/api/search?q=${currentKey(page.inB)}`,
    ];
    const headers = await tracker.device("E");
    const read = deviceDatabase(app, headers);
    const selector = { databaseId: page.items, rowId: page.inA };
    const copy = await collect(read, selector);
    const streams = (["G", "E", "S"] as const).map((account) => tracker.stream(account));
    /** Every answer, with its tag: of these, only a database has one, for those who open it. */
    const all = async () => {
      const answers: unknown[] = [];
      for (const account of partial)
        for (const url of [...places, `/api/databases/${page.items}/rows/${page.alone}`]) {
          const { statusCode, headers, body } = await client[account].get(url);
          expect(!!headers.etag, url).toBe(on && account !== "S" && url === `/api/databases/${page.items}`);
          answers.push([account, url, statusCode, body, headers.etag]);
        }
      // They read the whole of this one, which links to the tracker.
      for (const account of ["G", "E"] as const) {
        const { statusCode, headers, body } = await client[account].get(`/api/databases/${page.reports}`);
        expect([statusCode, headers.etag]).toEqual([200, expect.stringMatching(/^W?\/?".+"$/)]);
        answers.push([account, body, headers.etag]);
      }
      return answers;
    };
    const before = await all();
    const rows = `/api/databases/${page.items}/rows`;
    const inB = { title: `${SECRET} item of B`, values: { [column.estimate]: 1000, [column.labels]: ["label-b"] } };
    ok(await client.O.patch(`${rows}/${page.inB}`, { title: `${inB.title}, renamed`, values: { [column.estimate]: 99, [column.labels]: [] } }));
    const added = ok(await client.O.post(rows, { title: `${SECRET} new item`, values: { [column.project]: [page.b] } })).row.id;
    ok(await client.O.patch(`/api/databases/${page.sprints}/rows/${page.sprint}`, { title: `${SECRET} sprint, renamed` }));
    ok(await client.O.delete(`/api/pages/${added}`));
    expect(await all()).toEqual(before);
    expect(streams.flatMap((stream) => stream.heard())).toEqual([]);
    for (const { connection } of streams) connection.disconnect();
    const after = responsePage(await read("changes", selector, copy.page.cursor));
    // The place in the journal counts for the whole server. That a database changed is told while a copy is sent: see the line of the iPad.
    expect(after.changes).toEqual([]);
    ok(await client.O.patch(`${rows}/${page.inB}`, inB));
  });
});

describe("the list of routes", () => {
  const listed = [...matrix.flatMap(({ routes = [] }) => routes), ...Object.values(closed).flat(), ...Object.values(aside).flat()];
  const inNoList = (routes: Iterable<string>) => [...routes].filter((route) => !listed.includes(route)).sort();

  it("says of every route what somebody with a part of a database gets from it", () => {
    expect(registered.size).toBeGreaterThan(400);
    // Of a new route: does it say anything of a row, or let one be written? Then it belongs to a line of the matrix.
    // Otherwise to `closed` or `aside`.
    expect(inNoList(registered), "in no list").toEqual([]);
    expect(
      listed.filter((route, i) => listed.indexOf(route) !== i),
      "in two lists",
    ).toEqual([]);
    expect(
      listed.filter((route) => !registered.has(route)),
      "no longer a route",
    ).toEqual([]);
  });

  it("misses no new one, wherever it is", async () => {
    const before = new Set(registered);
    const server = fastify();
    const answer = async () => "";
    server.get("/api/invented", answer);
    // Below beginnings that exist, and with another method.
    for (const path of ["automations/:id/rows", "me/rows", "import/rows", "inbox/rows", "capture/rows", "gallery/used", "teams/:teamId/rows", "tokens/rows"])
      server.post(`/api/${path}`, answer);
    server.get("/api/automations/:id", answer);
    server.route({ method: ["GET", "DELETE"], url: "/api/mobile/v1/account/rows", handler: answer });
    server.get("/api/admin/*", answer);
    await server.register(async (part) => void part.get("/rows", answer), { prefix: "/api/mobile/v1/personal/timer" });
    await server.ready();
    await server.close();
    const added = [...registered].filter((route) => !before.has(route));
    for (const route of added) registered.delete(route);
    expect(added).toHaveLength(14);
    expect(added).toContain("GET /api/mobile/v1/personal/timer/rows");
    expect(inNoList(added)).toEqual(added.sort());
  });
});
