import { randomUUID } from "node:crypto";
import {
  openBlockers,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type MobileDatabaseFrame,
  type PageRole,
  type SelectOption,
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
import { linkWrites } from "../src/link-writes.js";
import { getPageRole } from "../src/permissions.js";
import { told } from "./activity-text.js";
import { Client, makeApp, usePartialDatabases } from "./helpers.js";
import { collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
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
    expect([...tested].sort()).toEqual(matrix.flatMap(({ place, pending }) => (pending ? [] : [place])).sort());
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
          expect(schema?.type === "schema" && schema.properties).toEqual(properties);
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
        expect(schema?.type === "schema" && schema.properties).toEqual(properties);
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
        expect(await linksOf(account, page.inA), account).toEqual([false, on ? [page.plain] : []]);
        expect(await linksOf(account, page.alone), account).toEqual([false, on ? [page.plain] : []]);
      }
      expect(await linksOf("S", page.alone)).toEqual([false, []]);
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
        for (const id of [page.plain, page.inB, page.none, randomUUID()])
          for (const input of [[id], { add: [id] }, { remove: [id] }, { add: [id], remove: [page.inB] }]) {
            const { statusCode, body } = await searched(tracker, account).patch(`/api/databases/${page.items}/rows/${row}`, { values: { [column.blockedBy]: input } });
            answers.push(`${statusCode} ${body}`);
          }
        expect(new Set(answers).size, account).toBe(1);
        expect(answers[0]).toMatch(/^404 /);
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
          // One they are sent and may not write says so, whatever else is wrong.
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
          const { rows, nextCursor, writable } = ok(answer);
          expect([rows.map(({ id }: { id: string }) => id).sort(), nextCursor, writable], account).toEqual([[...ids].sort(), null, false]);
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
        "POST /api/databases/:id/templates": [`${at}/templates`, {}],
        "PUT /api/databases/:id/default-template": [`${at}/default-template`, { templateId: null }],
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
        "PATCH /api/databases/:id/rows/:rowId",
        "POST /api/databases/:id/rows/delete",
        "GET /api/databases/:id/rows/search",
        "GET /api/databases/:id/groups",
      ];
      expect(Object.keys(routes("x")).concat(single).sort()).toEqual([...registered].filter((route) => route.includes(" /api/databases/:id")).sort());
      const unknown = Object.values(routes(randomUUID()));
      for (const account of partial)
        for (const [i, [route, [url, body]]] of Object.entries(routes(tracker.page.items)).entries()) {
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
        for (const row of [page.inA, page.alone])
          for (const target of [page.plain, page.inB, page.two, page.template, randomUUID(), null])
            for (const place of target ? [{ after: target }, { before: target }] : [{ after: null }])
              for (const values of [{}, { [column.estimate]: 1 }]) {
                const answer = await searched(tracker, account).patch(`/api/databases/${page.items}/rows/${row}`, { values, ...place });
                answers.add(`${answer.statusCode} ${answer.body}`);
              }
        expect([...answers], account).toEqual([expect.stringMatching(/^404 /)]);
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
        const answer = await client.O.request(route.split(" ")[0]!, url.replace("/views/any", `/views/${made.views[0]!.id}`), body);
        // The last view of a database can't be deleted; anything but "not found" will do.
        expect(answer.statusCode, `${route}: ${answer.body}`).not.toBe(404);
        if (!route.startsWith("DELETE /api/databases/:id/views")) expect(answer.statusCode, `${route}: ${answer.body}`).toBeLessThan(300);
      }
    });

    it("answers the iPad's copy of the database the same way", async () => {
      for (const account of partial) {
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
    /** Every answer, with its tag: of these, only a database has one. */
    const all = async () => {
      const answers: unknown[] = [];
      for (const account of partial)
        for (const url of [...places, `/api/databases/${page.items}/rows/${page.alone}`]) {
          const { statusCode, headers, body } = await client[account].get(url);
          expect(headers.etag, url).toBeUndefined();
          answers.push([account, url, statusCode, body]);
        }
      // They read the whole of this one, which links to the tracker.
      for (const account of ["G", "E"] as const) {
        const { statusCode, headers, body } = await client[account].get(`/api/databases/${page.reports}`);
        expect([statusCode, headers.etag]).toEqual([200, expect.stringMatching(/^W?\/?".+"$/)]);
        // With a part of the tracker, the tag still changes: a line of its own in the matrix, pending.
        answers.push([account, body, on ? null : headers.etag]);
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
