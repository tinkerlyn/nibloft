import type { FastifyInstance } from "fastify";
import type { DatabaseData, DatabaseProperty, FormulaResult } from "@nibloft/shared";
import type { EvaluationRow } from "@nibloft/shared/server/database-evaluation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pages } from "../src/db/schema.js";
import { computedCells, inTurns, startedOver, turnNow } from "../src/formula-turns.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** Computes for that long, as a formula does. */
function busy(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rowsOf = (length: number): EvaluationRow[] => Array.from({ length }, (_, i) => ({ id: `row-${i}`, title: `Row ${i}`, values: {} }));

describe("a read that computes for long", () => {
  /** Reads a table of rows, each with one cell that takes 20 ms. `computed` gets the rows whose cell was computed. */
  function table(rows: EvaluationRow[], computed: string[], surroundings = () => "") {
    return () => {
      const { cells } = computedCells("table", surroundings, (row) => row.title);
      return rows.map((row) => {
        const known = cells!.known(row, "p");
        if (known) return known.value?.value;
        busy(20);
        computed.push(row.id);
        const value = { kind: "text", value: `${row.title}!` } as const;
        cells!.keep(row, "p", { value }, 200_000);
        return value.value;
      });
    };
  }

  it("lets others work in between, and computes each cell for its answer once", async () => {
    const rows = rowsOf(60);
    const computed: string[] = [];
    let turns = 0;
    let longest = 0;
    let last = performance.now();
    const others = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
      turns++;
    }, 1);
    let runs = 0;
    const times = new Set<number>();
    const read = table(rows, computed);
    const answer = await inTurns(() => {
      if (startedOver()) times.add(turnNow());
      runs++;
      return read();
    });
    clearInterval(others);
    expect(answer).toEqual(rows.map((row) => `${row.title}!`));
    expect(runs).toBeGreaterThan(3);
    expect(turns).toBeGreaterThan(runs);
    expect(longest).toBeLessThan(1_000);
    // One time for all that was kept.
    expect(times.size).toBe(1);
    // The first run keeps nothing: what it computed is computed again.
    const counts = new Map<string, number>();
    for (const id of computed) counts.set(id, (counts.get(id) ?? 0) + 1);
    expect(counts.size).toBe(60);
    expect(Math.max(...counts.values())).toBe(2);
    expect(computed.length).toBeLessThan(60 + 30);
  });

  it("answers with one state of the data, and computes only what changed", async () => {
    const rows = rowsOf(60);
    const computed: string[] = [];
    let surroundings = "one";
    const reading = inTurns(table(rows, computed, () => surroundings));
    await wait(0);
    while (computed.length < 45) await wait(1);
    // The rows at the start have been computed, and are read again.
    rows[0]!.title = "Changed";
    rows.splice(1, 1);
    const answer = await reading;
    expect(answer).toHaveLength(59);
    expect(answer[0]).toBe("Changed!");
    expect(computed.filter((id) => id === "row-0")).toHaveLength(3);
    expect(computed.filter((id) => id === "row-2")).toHaveLength(2);

    // Something that all cells depend on.
    computed.length = 0;
    const again = inTurns(table(rows, computed, () => surroundings));
    while (computed.length < 45) await wait(1);
    surroundings = "two";
    await again;
    expect(computed.filter((id) => id === "row-2")).toHaveLength(3);
  });

  it("tells again what a kept cell read of linked rows", async () => {
    const property = { id: "linked", name: "Linked", type: "number", config: {}, position: 0 } as DatabaseProperty;
    const rows = rowsOf(40);
    const runs: string[][] = [];
    await inTurns(() => {
      const told: string[] = [];
      runs.push(told);
      const { cells, readRelated } = computedCells("table", () => "", (row) => row.title, (databaseId, rowId) => told.push(`${databaseId} ${rowId}`));
      for (const row of rows) {
        if (cells!.known(row, "outer")) continue;
        // Another formula of the row, read by this one.
        if (!cells!.known(row, "inner")) {
          readRelated!("other", `inner of ${row.id}`, property);
          busy(10);
          cells!.keep(row, "inner", { value: null }, 100);
        }
        readRelated!("other", row.id, property);
        busy(10);
        cells!.keep(row, "outer", { value: null }, 200_000);
      }
    });
    expect(runs.length).toBeGreaterThan(2);
    expect(new Set(runs.at(-1))).toEqual(new Set(rows.flatMap((row) => [`other ${row.id}`, `other inner of ${row.id}`])));
  });

  it("stops when nobody waits for the answer, and passes on errors", async () => {
    const computed: string[] = [];
    const socket = { destroyed: false };
    const reading = inTurns(table(rowsOf(200), computed), { raw: { socket } } as never);
    const stopped = expect(reading).rejects.toMatchObject({ code: "gone" });
    while (computed.length < 25) await wait(1);
    socket.destroyed = true;
    await stopped;
    expect(computed.length).toBeLessThan(60);

    let runs = 0;
    const read = table(rowsOf(60), []);
    await expect(
      inTurns(() => {
        if (++runs === 3) throw new Error("not found any more");
        return read();
      }),
    ).rejects.toThrow("not found any more");
    // The next one isn't held up by it.
    expect(await inTurns(table(rowsOf(30), []))).toHaveLength(30);
  });

  it("runs once if it doesn't take long, and inside another read", async () => {
    let runs = 0;
    const read = table(rowsOf(3), []);
    expect(
      await inTurns(() => {
        runs++;
        return read();
      }),
    ).toHaveLength(3);
    expect(runs).toBe(1);
    expect(computedCells("table", () => "", () => "").cells).toBeUndefined();
  });
});

describe("a database with formulas that take long", () => {
  let app: FastifyInstance;
  let owner: Client;
  let data: DatabaseData;
  const column = (name: string) => data.properties.find((p) => p.name === name)!.id;

  beforeEach(async () => {
    app = await makeApp();
    owner = await setupAdmin(app);
    data = (await owner.post("/api/databases", { workspaceId: await owner.personalWorkspace(), title: "Table" })).json().database;
    await owner.post(`/api/databases/${data.id}/properties`, { name: "Times", type: "number", config: {} });
  });
  afterEach(async () => {
    await app.close();
  });

  async function fill(expression: string, length: number) {
    await owner.post(`/api/databases/${data.id}/properties`, { name: "Result", type: "formula", config: { expression } });
    data = (await owner.get(`/api/databases/${data.id}`)).json().database;
    const { workspaceId } = app.db.select().from(pages).all().find((p) => p.id === data.id)!;
    const now = new Date();
    app.db.transaction((tx) => {
      for (let i = 0; i < length; i++)
        tx.insert(pages)
          .values({ id: `row-${i}`, workspaceId, parentId: data.id, kind: "row", title: `Row ${i}`, props: { [column("Times")]: i }, position: i, createdAt: now, updatedAt: now })
          .run();
    });
  }
  const table = async (client = owner) => {
    const res = await client.get(`/api/databases/${data.id}`);
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
    return new Map((res.json().database as DatabaseData).rows.map((row) => [row.id, row.values]));
  };
  // Some 8 million of the 10 million units of a cell, then the number of the row.
  const heavy = 'split(repeat("x,", 700)).map(split(repeat("y,", 200)).length()).sum() * 0 + prop("Times") * 2';

  it("answers others meanwhile, and gives each cell the same result as on its own", async () => {
    await fill(heavy, 250);
    const reading = table();
    let answered = 0;
    let done = false;
    void reading.finally(() => (done = true));
    while (!done) {
      const start = performance.now();
      expect((await owner.get("/api/auth/me")).statusCode).toBe(200);
      expect(performance.now() - start).toBeLessThan(2_000);
      if (!done) answered++;
      await wait(5);
    }
    expect(answered).toBeGreaterThan(3);
    const rows = await reading;
    expect(rows.size).toBe(250);
    for (let i = 0; i < 250; i++) expect(rows.get(`row-${i}`)![column("Result")]).toEqual({ kind: "number", value: i * 2 });
    const alone = await owner.get(`/api/databases/${data.id}/rows/row-7`);
    expect(alone.json().row.values).toEqual(rows.get("row-7"));
  }, 60_000);

  it("never mixes values from before and after a change", async () => {
    await fill(heavy, 250);
    const reading = table();
    let done = false;
    void reading.finally(() => (done = true));
    let changes = 0;
    for (; !done && changes < 6; changes++) {
      await wait(60);
      // All at once, as one change of the database.
      app.db.$client.prepare(`UPDATE pages SET props = json_set(props, '$."' || ? || '"', ?) WHERE id IN ('row-0', 'row-100', 'row-249')`).run(column("Times"), 1_000 + changes);
    }
    const rows = await reading;
    const numbers = ["row-0", "row-100", "row-249"].map((id) => rows.get(id)![column("Times")]);
    expect(changes).toBeGreaterThan(1);
    expect(numbers[0]).toBeGreaterThanOrEqual(1_000);
    expect(new Set(numbers).size).toBe(1);
    for (const values of rows.values()) expect(values[column("Result")]).toEqual({ kind: "number", value: (values[column("Times")] as number) * 2 });
  }, 60_000);

  it("asks for access again each time", async () => {
    await fill(heavy, 250);
    const alice = await inviteUser(app, owner, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const userId = await alice.id();
    expect((await owner.put(`/api/pages/${data.id}/shares`, { userId, role: "viewer" })).statusCode).toBe(200);
    const reading = alice.get(`/api/databases/${data.id}`);
    await wait(50);
    expect((await owner.delete(`/api/pages/${data.id}/shares/${userId}`)).statusCode).toBe(200);
    expect((await reading).statusCode).toBe(404);
  }, 60_000);

  it("shows a message in place of the formulas if they give far too much text together", async () => {
    // Four million characters each: a row can still be read, and the table opens so that the formula can be changed.
    await fill('let("long", repeat("y", 100000), split(repeat("x,", 39)).map(long).join(""))', 14);
    const rows = await table();
    expect(rows.size).toBe(14);
    for (const [id, values] of rows) {
      const result = values[column("Result")] as FormulaResult;
      expect(result.kind).toBe("error");
      expect(result.value).toMatch(/30 millions/);
      expect(values[column("Times")]).toBe(Number(id.slice(4)));
    }
    const alone = (await owner.get(`/api/databases/${data.id}/rows/row-7`)).json().row.values[column("Result")];
    expect(alone).toMatchObject({ kind: "text" });
    expect(alone.value).toHaveLength(4_000_000);
    const patched = await owner.patch(`/api/databases/${data.id}/properties/${column("Result")}`, { config: { expression: 'prop("Times")' } });
    expect(patched.statusCode, patched.body).toBe(200);
    expect((await table()).get("row-3")![column("Result")]).toEqual({ kind: "number", value: 3 });
  }, 60_000);
});
