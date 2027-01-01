import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { MobileDatabasePage } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { pagePermissions } from "../src/db/schema.js";
import { inviteUser, makeApp } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage, seedDatabase } from "./mobile-database-fixture.js";

/**
 * The copies of databases on somebody's devices are numbered, so that a device can tell which of two copies of a row is the
 * newer one. The numbers belong to the person.
 */

let app: FastifyInstance;
let seed: Awaited<ReturnType<typeof seedDatabase>>;
type Read = ReturnType<typeof deviceDatabase>;

beforeEach(async () => {
  app = await makeApp();
  seed = await seedDatabase(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const number = (page: MobileDatabasePage) => Number(page.watermark.seq);
const rename = (id: string, title: string) => app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(title, id);
const changes = async (read: Read, { cursor }: MobileDatabasePage, selection = {}) => responsePage(await read("changes", selection, cursor));
/** Somebody with one row of the database, on a device. */
async function guest(email: string) {
  const account = await inviteUser(app, seed.owner, { name: "Guest", email, password: "fixture-password" });
  const userId = await account.id();
  app.db.insert(pagePermissions).values({ pageId: "shared-row", userId, role: "editor" }).run();
  return { account, userId, read: deviceDatabase(app, await seed.headers(account)) };
}
const alone = { rowId: "shared-row" };

it("counts what each person is sent", async () => {
  const [one, other] = [await guest("one@example.test"), await guest("other@example.test")];
  const owner = deviceDatabase(app, await seed.headers(seed.owner));
  const first = (await collect(one.read, alone)).page;
  expect(number(first)).toBe(1);
  for (const id of ["sibling-row", "target-row", "host"]) rename(id, `${id}, edited`);
  await collect(owner);
  await collect(other.read, alone);
  expect(await changes(one.read, first, alone)).toMatchObject({ changes: [], watermark: first.watermark, cursor: first.cursor });
  // Its place among the others isn't sent: looking at it again counts for nothing.
  app.db.$client.prepare("UPDATE pages SET position = position + 7 WHERE id = 'shared-row'").run();
  expect(await changes(one.read, first, alone)).toMatchObject({ changes: [], watermark: first.watermark, cursor: first.cursor });
  expect(number((await collect(one.read, alone)).page)).toBe(2);

  const before = (await collect(one.read, alone)).page;
  rename("shared-row", "Edited");
  const told = await changes(one.read, before, alone);
  expect(told.changes.length).toBeGreaterThan(0);
  expect(number(told)).toBe(4);
  expect(number((await collect(other.read, alone)).page)).toBe(2);
});

it("numbers a newer copy higher on all devices of a person, whatever it is a copy of", async () => {
  const devices = [deviceDatabase(app, await seed.headers(seed.owner)), deviceDatabase(app, await seed.headers(seed.owner))];
  let last = 0;
  const newer = (page: MobileDatabasePage) => {
    expect(number(page)).toBeGreaterThan(last);
    last = number(page);
    return page;
  };
  const whole = newer((await collect(devices[0]!)).page);
  const row = newer((await collect(devices[0]!, alone)).page);
  const second = newer((await collect(devices[1]!)).page);
  rename("shared-row", "Edited");
  newer(await changes(devices[0]!, row, alone));
  newer(await changes(devices[1]!, second));
  newer(await changes(devices[0]!, whole));
  newer((await collect(devices[1]!, { databaseId: "target" })).page);
});

it("goes on from the numbers of the copies that a device has when the server is upgraded", async () => {
  const { account, userId } = await guest("earlier@example.test");
  const headers = await seed.headers(account);
  const { page, frames } = await collect(deviceDatabase(app, headers), alone);
  const sql = app.db.$client;
  // A checkpoint of the older server, and then the upgrade.
  const clock = Number(sql.prepare("SELECT seq FROM mobile_database_clock").pluck().get());
  expect(clock).toBeGreaterThan(10);
  sql
    .prepare("UPDATE mobile_database_checkpoints SET payload = json_remove(json_set(payload, '$.watermark.seq', ?), '$.seq') WHERE json_valid(payload)")
    .run(String(clock));
  sql.exec("DROP TABLE mobile_database_copies");
  sql.exec(fs.readFileSync(new URL("../migrations/mobile/0044_s28_database_copies.sql", import.meta.url), "utf8"));
  await app.close();
  app = await buildApp({ db: app.db, config: app.config });
  const read = deviceDatabase(app, headers);

  // One that is ahead of what the server has is still noticed by the number it came with.
  const earlier = sql.prepare("SELECT payload FROM mobile_database_checkpoints WHERE json_valid(payload) LIMIT 1").pluck().get();
  sql.prepare("UPDATE mobile_database_checkpoints SET payload = json_set(payload, '$.watermark.seq', '900000000') WHERE json_valid(payload)").run();
  const ahead = await read("changes", alone, page.cursor);
  expect([ahead.statusCode, ahead.json().reason]).toEqual([409, "cursor_ahead"]);
  sql.prepare("UPDATE mobile_database_checkpoints SET payload = ? WHERE json_valid(payload)").run(earlier);

  const same = await changes(read, page, alone);
  expect(same).toMatchObject({ changes: [], watermark: { seq: String(clock) } });
  rename("shared-row", "Edited");
  const told = await changes(read, page, alone);
  expect(number(told)).toBe(clock + 1);
  applyPage(frames, told);
  expect(number((await collect(read, alone)).page)).toBe(clock + 2);
  expect(sql.prepare("SELECT seq FROM mobile_database_copies WHERE user_id = ?").pluck().get(userId)).toBe(clock + 2);
});
