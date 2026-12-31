import type { FastifyInstance } from "fastify";
import type { DatabaseData, DatabaseProperty, FormulaResult } from "@nibloft/shared";
import type { EvaluationRow } from "@nibloft/shared/server/database-evaluation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pages } from "../src/db/schema.js";
import { computedCells, requireFormulas, startedOver, TURN_LIMITS, Turns, turnNow, type Asked } from "../src/formula-turns.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** Computes for that long, as a formula does. */
function busy(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}
/** A read as the routes ask for it, in a queue of its own unless one is given. */
const inTurns = <T>(read: () => T, asked: Partial<Asked<unknown, T>> = {}, turns = new Turns()) => turns.ask({ owner: "one", access: () => undefined, read, ...asked });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rowsOf = (length: number): EvaluationRow[] => Array.from({ length }, (_, i) => ({ id: `row-${i}`, title: `Row ${i}`, values: {} }));

describe("a read that computes for long", { timeout: 30_000 }, () => {
  /** Reads a table of rows, each with one cell that takes 20 ms. `computed` gets the rows whose cell was computed. */
  function table(rows: EvaluationRow[], computed: string[], surroundings = () => "") {
    return () => {
      const { cells } = computedCells("answer", "table", surroundings, (row) => row.title);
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
      const { cells, readRelated } = computedCells("answer", "table", () => "", (row) => row.title, (databaseId, rowId) => told.push(`${databaseId} ${rowId}`));
      for (const row of rows) {
        if (cells!.known(row, "outer")) continue;
        // Another formula of the row, read by this one.
        if (!cells!.known(row, "inner")) {
          readRelated!("other", `inner of ${row.id}`, property, row.id);
          busy(10);
          cells!.keep(row, "inner", { value: null }, 100);
        }
        readRelated!("other", row.id, property, row.id);
        busy(10);
        cells!.keep(row, "outer", { value: null }, 200_000);
      }
    });
    expect(runs.length).toBeGreaterThan(2);
    expect(new Set(runs.at(-1))).toEqual(new Set(rows.flatMap((row) => [`other ${row.id}`, `other inner of ${row.id}`])));
  });

  it("stops when nobody waits for the answer, and passes on errors", async () => {
    const computed: string[] = [];
    let gone = false;
    const reading = inTurns(table(rowsOf(200), computed), { gone: () => gone });
    const stopped = expect(reading).rejects.toMatchObject({ code: "gone" });
    while (computed.length < 25) await wait(1);
    gone = true;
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
    expect(computedCells("answer", "table", () => "", () => "").cells).toBeUndefined();
  });
});

describe("reads that wait for each other", { timeout: 30_000 }, () => {
  const limits = { ...TURN_LIMITS };
  afterEach(() => {
    Object.assign(TURN_LIMITS, limits);
  });

  /** Reads that compute for that long in cells of 10 ms, all in one queue. `order` gets their names as they are done. */
  function queue() {
    const turns = new Turns();
    const order: string[] = [];
    const runs = new Map<string, number>();
    const read = (name: string, ms: number, asked: Partial<Asked<unknown, string>> = {}) =>
      turns
        .ask({
          owner: name,
          access: () => undefined,
          read: () => {
            runs.set(name, (runs.get(name) ?? 0) + 1);
            const { cells } = computedCells("answer", "table", () => "", () => "");
            for (const row of rowsOf(ms / 10)) {
              if (cells!.known(row, "p")) continue;
              busy(10);
              cells!.keep(row, "p", { value: null }, 200_000);
            }
            return name;
          },
          ...asked,
        })
        .finally(() => order.push(name));
    return { turns, order, runs, read };
  }

  /**
   * The order of the runs, counted instead of timed: every run of a costly read computes one cell more, a quick one is
   * done at once, and a turn of fresh reads has one.
   */
  function counted({ linger = 0 } = {}) {
    Object.assign(TURN_LIMITS, { firstRun: 0, freshRun: 0, run: 0, longestRun: 0, lookAfter: 0, owed: 0, pause: 1, linger });
    const { read } = queue();
    const log: string[] = [];
    const ask = (name: string, cells: number, owner = name, asked: Partial<Asked<unknown, string>> = {}) =>
      read(name, 0, {
        ...asked,
        owner,
        read: () => {
          log.push(name);
          const kept = computedCells("answer", "table", () => "", () => "").cells!;
          for (const row of rowsOf(cells)) if (!kept.known(row, "p")) kept.keep(row, "p", { value: null }, 1);
          return name;
        },
      });
    /** Waits until there were that many runs. */
    const after = async (runs: number) => {
      while (log.length < runs) await wait(0);
    };
    return { log, ask, after };
  }
  const costly = (name: string) => name.startsWith("costly");

  it("a new one goes before all that compute for long, whoever asked for these", async () => {
    const { log, ask, after } = counted();
    const long = Array.from({ length: 8 }, (_, i) => ask(`costly ${i}`, 30));
    await after(20);
    const before = log.length;
    await ask("new", 0);
    expect(log.indexOf("new") - before).toBeLessThanOrEqual(1);
    // Those that compute for long take turns, so that none is ahead of the others.
    await Promise.all(long);
    const round = log.slice(log.indexOf("new") + 1).slice(0, 8);
    expect(new Set(round).size).toBe(8);
  });

  it("those of a page with many databases have one turn together while they are quick", async () => {
    const { log, ask, after } = counted();
    const long = ask("costly", 40);
    await after(5);
    TURN_LIMITS.freshRun = 5_000;
    const page = Array.from({ length: 20 }, (_, i) => ask(`database ${i}`, 0, "one"));
    await Promise.all(page);
    const runs = log.slice(log.findIndex((name) => !costly(name)));
    expect(runs.slice(0, 20).some(costly)).toBe(false);
    await long;
  });

  it("one that computes for long gets on however many new ones come", async () => {
    const { log, ask, after } = counted();
    const long = ask("costly", 10);
    await after(2);
    let done = false;
    void long.finally(() => (done = true));
    const others: Promise<string>[] = [];
    // Always more of them than there are turns.
    for (let i = 0; !done && i < 1_000; i++) {
      others.push(ask(`new ${i}`, 0), ask(`other ${i}`, 0));
      await wait(0);
    }
    expect(done).toBe(true);
    const runs = log.slice(0, log.lastIndexOf("costly") + 1);
    let fresh = 0;
    for (const name of runs) {
      fresh = costly(name) ? 0 : fresh + 1;
      expect(fresh).toBeLessThanOrEqual(TURN_LIMITS.freshTurns);
    }
    await Promise.all(others);
  });

  it("of one person: what they asked for last passes much else of theirs, and the first has its turn too", async () => {
    const { log, ask } = counted();
    const long = Array.from({ length: 30 }, (_, i) => ask(`costly ${i}`, 3, "one"));
    const table = ask("table", 0, "one");
    await table;
    expect(log.indexOf("table")).toBeLessThanOrEqual(3);
    await Promise.all(long);

    // Who keeps asking doesn't keep the first from its turn.
    log.length = 0;
    const waiting = ["first", "second"].map((name) => ask(name, 0, "one"));
    for (let i = 0; i < 10; i++) {
      waiting.push(ask(`later ${i}`, 0, "one"));
      await wait(0);
    }
    await Promise.all(waiting);
    expect(log.indexOf("first")).toBeLessThanOrEqual(3);
  });

  it("who asks for one after the other isn't held up by a long one each time", async () => {
    const { log, ask, after } = counted({ linger: 300 });
    const long = ask("costly", 60);
    await after(3);
    for (let i = 0; i < 20; i++) await ask(`database ${i}`, 0, "one");
    const runs = log.slice(log.indexOf("database 0"), log.indexOf("database 19") + 1);
    expect(runs.filter(costly).length).toBeLessThanOrEqual(20 / TURN_LIMITS.freshTurns);
    TURN_LIMITS.linger = 0;
    await long;
  });

  it("of one person that take long are finished one by one", async () => {
    const { log, ask } = counted();
    await Promise.all([ask("costly 0", 6, "one"), ask("costly 1", 6, "one"), ask("quick", 0, "one")]);
    expect(log.lastIndexOf("quick")).toBeLessThan(4);
    expect(log.lastIndexOf("costly 0")).toBeLessThan(log.lastIndexOf("costly 1"));
    expect(log.slice(log.lastIndexOf("costly 0") + 1).every((name) => name === "costly 1")).toBe(true);
    // Once each to begin with, then the first until it is done.
    expect(log.slice(0, log.lastIndexOf("costly 0")).filter((name) => name === "costly 1")).toHaveLength(1);
  });

  it("leave time for other requests, however many there are", async () => {
    const { read } = queue();
    let longest = 0;
    let last = performance.now();
    const others = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    await Promise.all(Array.from({ length: 20 }, (_, i) => read(`person ${i}`, i % 5 ? 30 : 300)));
    clearInterval(others);
    expect(longest).toBeLessThan(1_000);
  });

  it("are computed once if they are the same, for those who still have access when it is done", async () => {
    const { log, ask } = counted();
    const first = ask("first", 5);
    let open = true;
    const visitors = Array.from({ length: 50 }, (_, i) =>
      ask("link", 20, "link", {
        same: "table",
        access: () => {
          // The first of them, who it is computed for at first, and another one.
          if (!open && i % 25 === 0) throw new Error("closed");
        },
      }),
    );
    const settled = Promise.allSettled(visitors);
    await first;
    open = false;
    const answers = await settled;
    expect(answers.map(({ status }) => status)).toEqual(answers.map((_, i) => (i % 25 ? "fulfilled" : "rejected")));
    // One run for each cell, and the one that has them all.
    expect(log.filter((name) => name === "link")).toHaveLength(21);
    // Someone without access doesn't join.
    const long = ask("first", 5);
    const joining = ask("link", 1, "link", { same: "table" });
    await expect(ask("link", 1, "link", { same: "table", access: () => { throw new Error("no access"); } })).rejects.toThrow("no access");
    await Promise.all([long, joining]);
  });

  it("are refused with a time to ask again if one person has too many, except for what is saved already", async () => {
    TURN_LIMITS.waiting = 3;
    TURN_LIMITS.sharing = 2;
    const { read } = queue();
    const waiting = [read("other", 600), ...Array.from({ length: 3 }, () => read("one", 20))];
    await expect(read("one", 20)).rejects.toMatchObject({ statusCode: 429, code: "too_many_requests", data: { retryAfter: 5 } });
    waiting.push(read("one", 20, { always: true }), read("two", 20, { same: "table" }), read("two", 20, { same: "table" }));
    await expect(read("two", 20, { same: "table" })).rejects.toMatchObject({ statusCode: 429 });
    await Promise.all(waiting);
    expect(await read("one", 20)).toBe("one");
  });

  it("end, also if all they compute is of no use each time", async () => {
    TURN_LIMITS.lost = 3;
    let state = 0;
    let runs = 0;
    const read = () => {
      runs++;
      const withheld = (() => {
        try {
          requireFormulas();
        } catch {
          return true;
        }
      })();
      const { cells } = computedCells("answer", "table", () => String(state++), () => "");
      for (const row of rowsOf(100)) {
        if (cells!.known(row, "p")) continue;
        busy(10);
        cells!.keep(row, "p", { value: null }, 200_000);
      }
      return withheld ? "without" : "with";
    };
    expect(await inTurns(read, { without: ["text", "long"] })).toBe("without");
    expect(runs).toBeLessThan(10);
    await expect(inTurns(read)).rejects.toMatchObject({ statusCode: 503, code: "try_again", data: { retryAfter: 60 } });
  });

  it("end when the server stops", async () => {
    const { turns, read } = queue();
    const reading = Array.from({ length: 20 }, (_, i) => read(`person ${i % 5}`, 5_000));
    const settled = Promise.allSettled(reading);
    await wait(300);
    const start = performance.now();
    turns.close();
    for (const answer of await settled) expect(answer).toMatchObject({ status: "rejected", reason: { statusCode: 503 } });
    expect(performance.now() - start).toBeLessThan(600);
    await expect(read("late", 5_000)).rejects.toMatchObject({ statusCode: 503 });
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
  // Some 7 million units a cell, then the number of the row.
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
