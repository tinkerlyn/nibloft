/** Notices by e-mail, and the switches for them and for watching by itself. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AccountEmailKind, NoticeGroup, WatchPrefs } from "@nibloft/shared";
import Database from "better-sqlite3";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { NOTICE_WAIT } from "../src/notices.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";

vi.setConfig({ testTimeout: 30_000 });
type Mail = { to: string; subject: string; text: string; html: string };
const SMTP = { provider: "smtp", from: "Nibloft <nibloft@example.com>", smtp: { host: "127.0.0.1", port: 25, security: "none", user: "" } };

let app: FastifyInstance;
let mails: Mail[];
/** Set: the mail server refuses everything, after noting what it was asked to send. */
let refuses: boolean;
let tried: number;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const raw = () => app.db.$client;
const start = async () => {
  [mails, refuses, tried] = [[], false, 0];
  app = await makeApp(
    undefined,
    {},
    {
      mailSender: async (mail) => {
        tried++;
        if (refuses) throw new Error("The mail server is away");
        mails.push(mail);
      },
    },
  );
};
const deliver = async () => {
  await app.eventDelivery.idle();
  await app.mailer.idle();
};
/** The changes are delivered, their wait is over, and what is to be mailed is mailed. */
const wait = async () => {
  await deliver();
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  await deliver();
};
/** Another attempt at what failed. */
const again = async () => {
  raw().prepare("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'").run();
  await deliver();
};
const to = (address: string) => mails.filter((mail) => mail.to === address);
const wants = async (who: Client, prefs: Partial<Record<AccountEmailKind, boolean>>) => ok(await who.put("/api/account/email", prefs));

afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe("for people of the space", () => {
  let boris: Client;
  let alice: Client;
  let carl: Client;
  const id = { boris: "", alice: "", carl: "" };
  let space: string;
  let tasks: string;
  let col: { status: string; who: string; due: string };

  beforeEach(async () => {
    await start();
    boris = await setupAdmin(app);
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice", locale: "en" });
    carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "password-carl", locale: "de" });
    Object.assign(id, { boris: await boris.id(), alice: await alice.id(), carl: await carl.id() });
    ok(await boris.put("/api/admin/mail", SMTP));
    space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
    for (const userId of [id.alice, id.carl]) ok(await boris.put(`/api/workspaces/${space}/members`, { userId, role: "editor" }));
    const { database } = ok(await boris.post("/api/databases", { workspaceId: space, title: "Tasks" }));
    tasks = database.id;
    const column = async (name: string, type: string, config = {}) =>
      ok(await boris.post(`/api/databases/${tasks}/properties`, { name, type, config })).property.id as string;
    const options = [
      { id: "todo", name: "To do", color: "gray", group: "todo" },
      { id: "doing", name: "Doing", color: "blue", group: "in_progress" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ];
    col = { status: await column("Status", "status", { options }), who: await column("Assignee", "person"), due: await column("Due", "date") };
    ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status: col.status, assignee: col.who, due: col.due }));
  });

  const add = async (title: string, values: Record<string, unknown> = {}, by = boris) =>
    ok(await by.post(`/api/databases/${tasks}/rows`, { title, values })).row.id as string;
  const edit = async (row: string, values: Record<string, unknown>, by = boris) => ok(await by.patch(`/api/databases/${tasks}/rows/${row}`, { values }));
  const watch = async (page: string, by: Client, watching = true) => ok(await by.put(`/api/pages/${page}/watch`, { watching }));
  const inbox = async (by: Client) => (ok(await by.get("/api/notices")).groups as NoticeGroup[]).flatMap(({ notices }) => notices);

  it("whoever is assigned gets one, in their language, with a link to the item; not who turned it off, nor who did it", async () => {
    ok(await boris.post(`/api/databases/${tasks}/properties`, { name: "ID", type: "unique_id", config: { prefix: "WEB" } }));
    const row = await add("Fix <login>", { [col.who]: [id.alice, id.carl, id.boris] });
    await wait();
    await wait();
    expect(to("boris@example.com")).toEqual([]);
    expect(mails).toHaveLength(2);
    const [english] = to("alice@example.com") as [Mail];
    expect(english.subject).toBe("WEB-1 Fix <login> – Boris assigned this to you");
    expect(english.text).toContain(`Open in Nibloft: http://localhost:3000/page/${row}`);
    expect(english.text).toContain("http://localhost:3000/account/notifications");
    expect(english.html).toContain("Fix &lt;login&gt;");
    expect(to("carl@example.com")[0]!.subject).toBe("WEB-1 Fix <login> – Boris hat dir das zugewiesen");

    await wants(alice, { assigned: false });
    await add("Another", { [col.who]: [id.alice, id.carl] });
    await wait();
    expect([to("alice@example.com").length, to("carl@example.com").length]).toEqual([1, 2]);
    // In the app they are told all the same.
    expect((await inbox(alice)).map(({ kind }) => kind)).toEqual(["assigned", "assigned"]);
  });

  it("an option used by 500 items is deleted, then the columns: nobody is told, by a notice or by e-mail", { timeout: 120_000 }, async () => {
    for (const who of [alice, carl]) await wants(who, { watched: true });
    const rows: string[] = [];
    for (let n = 0; n < 500; n++) rows.push(await add(`Item ${n}`, { [col.status]: "doing", [col.who]: [id.alice], [col.due]: { start: "2027-01-05" } }));
    for (const row of rows.slice(0, 20)) await watch(row, carl);
    // Whoever is responsible watches by itself.
    expect(raw().prepare("SELECT count(*) FROM page_watches WHERE user_id = ? AND watching").pluck().get(id.alice)).toBe(500);
    await wait();
    mails.length = 0;
    const told = async () => ({ mails: mails.length, alice: (await inbox(alice)).length, carl: (await inbox(carl)).length, given: raw().prepare("SELECT count(*) FROM events WHERE kind = 'notice.given'").pluck().get() });
    const before = await told();
    const statusOf = async () => {
      const { database } = ok(await boris.get(`/api/databases/${tasks}`));
      return database.rows.filter(({ values }: { values: Record<string, unknown> }) => values[col.status]).length;
    };
    expect(await statusOf()).toBe(500);

    const options = [
      { id: "todo", name: "To do", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ];
    ok(await boris.patch(`/api/databases/${tasks}/properties/${col.status}`, { config: { options } }));
    expect(await statusOf()).toBe(0);
    await wait();
    expect(await told()).toEqual(before);

    for (const column of [col.due, col.status, col.who]) ok(await boris.delete(`/api/databases/${tasks}/properties/${column}`));
    await wait();
    // Without a column for who is responsible, what was said of it no longer shows.
    const { alice: shown, ...rest } = before;
    expect(await told()).toEqual({ ...rest, alice: expect.toSatisfy((n: number) => n <= shown) });
  });

  it("what is watched: off until it is turned on, then ten quick changes are one", async () => {
    const row = await add("A", { [col.status]: "todo", [col.due]: { start: "2027-01-05" } });
    await watch(row, alice);
    await edit(row, { [col.status]: "doing" });
    await wait();
    expect(mails).toEqual([]);
    expect(raw().prepare("SELECT count(*) FROM events WHERE kind = 'notice.given'").pluck().get()).toBe(0);

    await wants(alice, { watched: true });
    for (let i = 0; i < 9; i++) await edit(row, { [col.status]: i % 2 ? "doing" : "todo" });
    await edit(row, { [col.status]: "done", [col.due]: { start: "2027-02-05" }, [col.who]: [id.carl] });
    await wait();
    const [mail, ...others] = to("alice@example.com");
    expect(others).toEqual([]);
    expect(mail!.subject).toBe("A – Boris changed the status");
    expect(mail!.text).toContain("Doing → Done\nThe due date changed: Jan 5, 2027 → Feb 5, 2027\nAdded: Carl\n\nYou watch this\n");
  });

  it("comments: whoever watches gets one, and who is mentioned only that of the mention", async () => {
    const row = await add("A");
    for (const by of [alice, carl]) await watch(row, by);
    await wants(alice, { watched: true });
    await wants(carl, { watched: true });
    const { thread } = ok(await boris.post(`/api/pages/${row}/comments`, { body: `Look, <@${id.alice}>` }));
    await wait();
    expect(to("alice@example.com").map(({ subject }) => subject)).toEqual(["Boris mentioned you in A"]);
    expect(to("carl@example.com").map(({ subject }) => subject)).toEqual(["A – Boris hat kommentiert"]);
    expect(to("carl@example.com")[0]!.text).toContain(`/page/${row}?comment=${thread.id}`);
  });

  it("the two switches are apart: a notice about both comes for either, and says what was wanted", async () => {
    const row = await add("A", { [col.status]: "todo" });
    await wants(alice, { assigned: false, watched: true });
    await edit(row, { [col.who]: [id.alice, id.carl], [col.status]: "doing" });
    await wait();
    expect(to("alice@example.com").map(({ subject }) => subject)).toEqual(["A – Boris changed the status"]);
    expect(to("carl@example.com")[0]!.subject).toContain("zugewiesen");
  });

  it("asks once more when it is sent: not without access, not stopped meanwhile, not turned off, not done, not a disabled account", async () => {
    await wants(alice, { watched: true });
    const change = async () => {
      const row = await add("Secret plan", { [col.status]: "todo", [col.who]: [id.carl] });
      await watch(row, alice);
      await edit(row, { [col.status]: "doing" });
      refuses = true;
      await wait();
      refuses = false;
      expect(mails).toEqual([]);
      return row;
    };
    const expectNothing = async () => {
      await again();
      expect(mails).toEqual([]);
      expect(raw().prepare("SELECT count(*) FROM event_deliveries WHERE state <> 'done'").pluck().get()).toBe(0);
    };
    await change();
    for (const userId of [id.alice, id.carl]) ok(await boris.delete(`/api/workspaces/${space}/members/${userId}`));
    await expectNothing();
    for (const userId of [id.alice, id.carl]) ok(await boris.put(`/api/workspaces/${space}/members`, { userId, role: "editor" }));

    await watch(await change(), alice, false);
    await wants(carl, { assigned: false });
    await expectNothing();
    await wants(carl, { assigned: true });

    await change();
    for (const by of [alice, carl]) ok(await by.post("/api/notices/done", { ids: (await inbox(by)).map((notice) => notice.id) }));
    await expectNothing();

    await change();
    raw().prepare("UPDATE users SET disabled = 1 WHERE id IN (?, ?)").run(id.alice, id.carl);
    await expectNothing();
    raw().prepare("UPDATE users SET disabled = 0").run();

    // Nothing of it was in the way of what comes next.
    const row = await add("B", { [col.who]: [id.carl] });
    await wait();
    expect(mails.map((mail) => mail.text.includes(row))).toEqual([true]);
  });

  it("is sent later when the mail server was away, once, and holds up nobody", async () => {
    refuses = true;
    const row = await add("A", { [col.who]: [id.alice, id.carl] });
    await wait();
    expect([tried, mails.length]).toEqual([2, 0]);
    refuses = false;
    // While those of before still wait for their next attempt.
    await add("B", { [col.who]: [id.alice] });
    await wait();
    expect(mails.map(({ subject }) => subject)).toEqual(["B – Boris assigned this to you"]);
    raw().prepare("UPDATE pages SET title = 'Renamed' WHERE id = ?").run(row);
    await again();
    await again();
    expect(mails.map(({ subject }) => subject).sort()).toEqual([
      "B – Boris assigned this to you",
      "Renamed – Boris assigned this to you",
      "Renamed – Boris hat dir das zugewiesen",
    ]);
  });

  it("an import is one for each person, a single item one about that item", async () => {
    const csv = (names: string[]) => ["Name,Status,Assignee", ...names.map((name, i) => `Row ${i},To do,${name}`)].join("\n");
    ok(await boris.post(`/api/databases/${tasks}/import`, { csv: csv([...Array<string>(30).fill("Alice"), "Carl"]), createColumns: false }));
    await wait();
    expect(to("alice@example.com").map(({ subject }) => subject)).toEqual(["Tasks – Boris imported 30 items assigned to you"]);
    expect(to("alice@example.com")[0]!.text).toContain(`/page/${tasks}`);
    expect(to("carl@example.com").map(({ subject }) => subject)).toEqual(["Row 30 – Boris hat dir das zugewiesen"]);
  });

  it("a server that sends no e-mail makes no events for it, and says so in the settings", async () => {
    ok(await boris.delete("/api/admin/mail"));
    await add("A", { [col.who]: [id.alice] });
    await wait();
    expect(raw().prepare("SELECT count(*) FROM events WHERE kind = 'notice.given'").pluck().get()).toBe(0);
    expect(ok(await alice.get("/api/account/email")).enabled).toBe(false);
    expect((await inbox(alice)).length).toBe(1);
    // Turned off while one waits: it goes nowhere, and isn't tried again.
    ok(await boris.put("/api/admin/mail", SMTP));
    refuses = true;
    await add("B", { [col.who]: [id.alice] });
    await wait();
    ok(await boris.delete("/api/admin/mail"));
    await again();
    expect(raw().prepare("SELECT count(*) FROM event_deliveries WHERE state <> 'done'").pluck().get()).toBe(0);
  });

  it("the switches keep what was chosen before there were new ones, and say what is on for whoever never chose", async () => {
    raw()
      .prepare("UPDATE users SET email_prefs = ? WHERE id = ?")
      .run(JSON.stringify({ mentions: false }), id.alice);
    expect(ok(await alice.get("/api/account/email")).prefs).toEqual({ assigned: true, mentions: false, replies: true, watched: false, reminders: true });
    expect((await wants(alice, { watched: true })).prefs).toMatchObject({ mentions: false, watched: true });
  });

  it("each reason to watch by itself can be turned off alone", async () => {
    const reasons = ["created", "assigned", "commented", "mentioned"] as const;
    const all = { created: true, assigned: true, commented: true, mentioned: true };
    expect(ok(await alice.get("/api/account/watching")).prefs).toEqual(all);
    const watching = async (row: string) => ok(await alice.get(`/api/pages/${row}/watch`)).watching as boolean;
    const doing: Record<keyof WatchPrefs, () => Promise<string>> = {
      created: () => add("Mine", {}, alice),
      assigned: () => add("A", { [col.who]: [id.alice] }),
      commented: async () => {
        const row = await add("A");
        ok(await alice.post(`/api/pages/${row}/comments`, { body: "Hello" }));
        return row;
      },
      mentioned: async () => {
        const row = await add("A");
        ok(await boris.post(`/api/pages/${row}/comments`, { body: `<@${id.alice}>` }));
        return row;
      },
    };
    const before = await doing.assigned();
    for (const off of reasons) {
      expect(ok(await alice.put("/api/account/watching", { [off]: false })).prefs).toEqual({ ...all, [off]: false });
      for (const reason of reasons) expect([off, reason, await watching(await doing[reason]())]).toEqual([off, reason, reason !== off]);
      ok(await alice.put("/api/account/watching", { [off]: true }));
    }
    // What was watched stays, and nobody else is changed by it.
    ok(await alice.put("/api/account/watching", { assigned: false }));
    expect(await watching(before)).toBe(true);
    expect(ok(await carl.get("/api/account/watching")).prefs).toEqual(all);
    for (const wrong of [{ manual: false }, { created: 1 }, { userId: id.carl, created: false }]) ok(await alice.put("/api/account/watching", wrong), 400);
    ok(await new Client(app).get("/api/account/watching"), 401);
  });

  it("ten changes with the server killed in the middle are one e-mail, over SMTP", async () => {
    const row = await add("A", { [col.status]: "todo" });
    await watch(row, alice);
    await wants(alice, { watched: true });
    const received: string[] = [];
    const smtp = net.createServer((socket) => {
      let text: string | null = null;
      socket.on("error", () => undefined).write("220 test\r\n");
      let rest = "";
      socket.on("data", (chunk) => {
        const lines = (rest + String(chunk)).split("\r\n");
        rest = lines.pop()!;
        for (const line of lines) {
          if (text !== null && line === ".") {
            received.push(text);
            text = null;
            socket.write("250 taken\r\n");
          } else if (text !== null) text += `${line}\n`;
          else if (line === "DATA") {
            text = "";
            socket.write("354 go on\r\n");
          } else if (line === "QUIT") socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
    });
    await once(smtp.listen(0, "127.0.0.1"), "listening");
    ok(await boris.put("/api/admin/mail", { ...SMTP, smtp: { ...SMTP.smtp, port: (smtp.address() as net.AddressInfo).port } }));
    const dataDir = makeTestTempDir("stopped-notice-mail-");
    fs.writeFileSync(path.join(dataDir, "nibloft.db"), raw().serialize());
    const { PATH = "", HOME = "", TMPDIR = "" } = process.env;
    const run = async (work: (change: (status: string) => Promise<void>) => Promise<void>, end: NodeJS.Signals) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...{ PATH, HOME, TMPDIR, HOST: "127.0.0.1", PORT: "0", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" },
          ...{ APP_SECRET: app.config.appSecret, APP_URL: app.config.appUrl },
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = once(child, "exit");
      try {
        let output = "";
        for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
        const address = await vi.waitFor(
          () => {
            const found = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
            if (!found) throw new Error(`Not listening yet: ${output}`);
            return found;
          },
          { timeout: 50_000, interval: 50 },
        );
        await work(async (status) => {
          const res = await fetch(`${address}/api/databases/${tasks}/rows/${row}`, {
            method: "PATCH",
            headers: { cookie: boris.cookie, "content-type": "application/json" },
            body: JSON.stringify({ values: { [col.status]: status } }),
          });
          expect(res.status, output).toBe(200);
        });
      } finally {
        child.kill(end);
        await exited;
      }
    };
    const onDisk = (work: (db: Database.Database) => void) => {
      const db = new Database(path.join(dataDir, "nibloft.db"));
      try {
        work(db);
      } finally {
        db.close();
      }
    };
    const waiting = (db: Database.Database) => db.prepare("SELECT count(*) FROM event_deliveries WHERE state = 'waiting'").pluck().get();
    try {
      await run(async (change) => {
        for (let i = 0; i < 5; i++) await change(i % 2 ? "todo" : "doing");
      }, "SIGKILL");
      onDisk((db) => db.prepare("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'").run());
      await run(async (change) => {
        for (let i = 0; i < 5; i++) await change(i % 2 ? "doing" : "done");
        await vi.waitFor(() => onDisk((db) => expect(waiting(db)).toBe(0)), { timeout: 15_000 });
        expect(received).toEqual([]);
        onDisk((db) => db.prepare("UPDATE notifications SET ready_at = 0").run());
        await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
        await vi.waitFor(() => onDisk((db) => expect(waiting(db)).toBe(0)), { timeout: 15_000 });
      }, "SIGTERM");
      // Started once more: it isn't sent again.
      await run(async () => new Promise((resolve) => setTimeout(resolve, 1500)), "SIGTERM");
      expect(received).toHaveLength(1);
      expect(received[0]).toMatch(/^To: alice@example\.com$/m);
      expect(received[0]!.replace(/=\n/g, "")).toMatch(/To do =E2=86=92 Done/);
    } finally {
      smtp.close();
      removeTestTempDirSync(dataDir);
    }
  }, 120_000);
});

describe("for somebody who reads a part of the database", () => {
  let tr: LeakTracker;
  let status: string;
  let due: string;
  const O = () => tr.client.O;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  const make = async (title: string, project: string, values = {}) =>
    ok(await O().post(`/api/databases/${tr.page.items}/rows`, { title, values: { [tr.column.project]: [project], ...values } })).row.id as string;
  const write = async (row: string, values: object) => (await pause(), ok(await O().patch(`/api/databases/${tr.page.items}/rows/${row}`, { values })));
  /** Their e-mails, and none of what the others get. */
  let address: string;
  const theirs = () => to(address).map(({ subject, text }) => `${subject}\n${text}`);

  beforeEach(async () => {
    await start();
    tr = await makeLeakTracker(app);
    await tr.followProjects();
    const add = async (name: string, type: string, config = {}) =>
      ok(await O().post(`/api/databases/${tr.page.items}/properties`, { name, type, config })).property.id as string;
    const option = (id: string, name: string, group: string) => ({ id, name, color: "red", group });
    status = await add("Status", "status", {
      options: [option("todo", "To do", "todo"), option("b", "Only in B", "in_progress"), option("done", "Done", "done")],
    });
    due = await add("Due", "date");
    ok(await O().put(`/api/databases/${tr.page.items}/task-columns`, { status, assignee: tr.column.lead, due }));
    ok(await O().put("/api/admin/mail", SMTP));
    await wants(tr.client.E, { watched: true });
    address = raw().prepare("SELECT email FROM users WHERE id = ?").pluck().get(tr.ids.E) as string;
  }, 60_000);

  it("nothing once the item left their project, not even what waited; what it was before it came isn't said", async () => {
    const row = await make("Item", tr.page.a, { [status]: "todo" });
    ok(await tr.client.E.put(`/api/pages/${row}/watch`, { watching: true }));
    await write(row, { [status]: "done" });
    refuses = true;
    await wait();
    refuses = false;
    await write(row, { [tr.column.project]: [tr.page.b], [status]: "b" });
    await again();
    await wait();
    expect(theirs()).toEqual([]);
    await write(row, { [tr.column.project]: [tr.page.a], [status]: "todo", [tr.column.lead]: [tr.ids.E] });
    await wait();
    expect(theirs()).toHaveLength(1);
    expect(theirs()[0]).toMatch(/assigned to you/);
    expect(theirs()[0]).not.toContain("Only in B");
  });

  it("no column and no option that was hidden from them before it was sent", async () => {
    const row = await make("Item", tr.page.a, { [status]: "b", [due]: { start: "2027-01-01" } });
    ok(await tr.client.E.put(`/api/pages/${row}/watch`, { watching: true }));
    await write(row, { [status]: "done", [due]: null });
    refuses = true;
    await wait();
    refuses = false;
    const config = JSON.parse(raw().prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(status) as string);
    config.options[1].when = { propertyId: tr.column.project, isAnyOf: [tr.page.b] };
    raw().prepare("UPDATE database_properties SET config = ? WHERE id = ?").run(JSON.stringify(config), status);
    const answer = ok(await O().get(`/api/databases/${tr.page.items}/presentation`));
    const { document, version } = answer.document ? answer : answer.presentation;
    const properties = { ...document.properties, [due]: { propertyId: tr.column.project, isAnyOf: [tr.page.b] } };
    ok(await O().put(`/api/databases/${tr.page.items}/presentation`, { baseVersion: version, document: { ...document, properties } }));
    await again();
    expect(theirs()).toHaveLength(1);
    expect(theirs()[0]).toContain("→ Done");
    expect(theirs()[0]).not.toMatch(/Only in B|2027/);
  });

  it("an import is one e-mail with the number of their items, though each has a notice", async () => {
    const value = (sql: string, id: string) => raw().prepare(sql).pluck().get(id) as string;
    const column = (id: string) => value("SELECT name FROM database_properties WHERE id = ?", id);
    const title = (id: string) => value("SELECT title FROM pages WHERE id = ?", id);
    const name = value("SELECT name FROM users WHERE id = ?", tr.ids.E);
    const csv = (projects: string[]) =>
      [
        `Name,${column(tr.column.project)},${column(tr.column.lead)}`,
        ...projects.map((project, i) => `Row ${i} of ${project === tr.page.b ? "B" : "A"},${title(project)},${name}`),
      ].join("\n");
    const { a, b } = tr.page;
    ok(await O().post(`/api/databases/${tr.page.items}/import`, { csv: csv([a, b, a, b, b, a]), createColumns: false }));
    await wait();
    expect(theirs()).toHaveLength(1);
    expect(theirs()[0]).toMatch(/\b3\b/);
    expect(theirs()[0]).toContain("/reminders");
    expect(theirs()[0]).not.toMatch(/\b6\b|of B/);
    expect(ok(await tr.client.E.get("/api/notices")).groups).toHaveLength(3);
    // Of the next one a single item is theirs: that one is named.
    ok(await O().post(`/api/databases/${tr.page.items}/import`, { csv: csv([b, a, b]), createColumns: false }));
    await wait();
    expect(theirs()).toHaveLength(2);
    expect(theirs()[1]).toContain("Row 1 of A");
  });
});
