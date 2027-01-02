import { randomUUID } from "node:crypto";
import type { DatabaseData } from "@nibloft/shared";
import type { TrackerInfo } from "@nibloft/shared/trackers";
import type { NewTrackerInput, PartProgress, SetupStepName, TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** What the tests of setting up a tracker share (tracker-setup*.test.ts). */

export const FEATURE = "/api/features/product_management";
export let app: FastifyInstance;
/** Owns the space; also the administrator. */
export let anna: Client;
/** An editor of the space, and somebody with nothing of it. */
export let ada: Client;
export let cleo: Client;
export let space: string;
/** What was mailed, once an administrator has set up a mail server. */
export let mails: { to: string; subject: string }[];

export const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
export const notFound = (res: LightMyRequestResponse, what = "") => expect([res.statusCode, res.json().error], what).toEqual([404, "not_found"]);
export const person = (name: string, locale = "en") =>
  inviteUser(app, anna, { name, email: `${name.toLowerCase()}@example.com`, password: `${name}-password`, locale });
export const turn = async (enabled: boolean, id = space) => ok(await anna.patch(`/api/workspaces/${id}/features/product_management`, { enabled }));
export const newSpace = async (client = anna) => {
  const { id } = ok(await client.post("/api/workspaces", { name: "Team" })).workspace;
  ok(await client.patch(`/api/workspaces/${id}/features/product_management`, { enabled: true }));
  return id as string;
};

export const WEB: NewTrackerInput = { name: "Web", project: { name: "Website", key: "WEB" } };
export const begin = (answers: NewTrackerInput = WEB, { client = anna, into = space, id = randomUUID() as string } = {}) =>
  client.post(`${FEATURE}/spaces/${into}/setups`, { id, kind: "new", answers });
export const setUp = async (...given: Parameters<typeof begin>) => ok(await begin(...given)).setup as TrackerSetupInfo;
export const goOn = async (id: string, client = anna) => ok(await client.post(`${FEATURE}/setups/${id}/continue`)).setup as TrackerSetupInfo;
export const waiting = async (into = space) => ok(await anna.get(`${FEATURE}/spaces/${into}/setups`)).setups as TrackerSetupInfo[];
export const trackerList = async (into = space) => ok(await anna.get(`${FEATURE}/spaces/${into}/trackers`)).trackers as TrackerInfo[];
export const database = async (id: string, client = anna) => ok(await client.get(`/api/databases/${id}`)).database as DatabaseData;
export const databasesOf = async ({ trackerId }: TrackerSetupInfo, into = space) => {
  const { parts } = (await trackerList(into)).find(({ id }) => id === trackerId)!;
  return Object.fromEntries(parts.flatMap(({ part, database }) => (database ? [[part, database.id]] : []))) as Record<string, string>;
};
export const named = (data: DatabaseData, name: string) => data.properties.find((property) => property.name === name)!;
export const optionsOf = (data: DatabaseData, name: string) => named(data, name).config.options!.map((option) => option.name);
export const progressOf = async (pageId: string, client = anna) => ok(await client.get(`${FEATURE}/progress/${pageId}`)).progress as PartProgress | null;

/** Fails one step at its very end, after all it did, until `repair`. */
export function breakStep(name: SetupStepName) {
  app.db.run(
    sql.raw(`CREATE TEMP TRIGGER broken_step BEFORE UPDATE OF steps ON tracker_setups
      WHEN (SELECT json_extract(value, '$.state') FROM json_each(NEW.steps) WHERE json_extract(value, '$.name') = '${name}') = 'done'
      BEGIN SELECT RAISE(ABORT, 'stopped for the test'); END`),
  );
  return () => app.db.run(sql.raw("DROP TRIGGER broken_step"));
}

/** Everything a space has, with each id replaced by its number in the order of appearance. */
export function contentsOf(into: string) {
  const all = (query: string) => app.db.$client.prepare(query).all(into);
  const inSpace = "(SELECT id FROM pages WHERE workspace_id = ?)";
  const found = {
    pages: all(
      "SELECT id, kind, parent_id, title, icon, template, default_template_id, position, props, content_json FROM pages WHERE workspace_id = ? ORDER BY rowid",
    ),
    columns: all(`SELECT id, database_id, name, type, config, position FROM database_properties WHERE database_id IN ${inSpace} ORDER BY rowid`),
    views: all(
      `SELECT id, database_id, name, type, config, position, owner_page_id, owner_block_id, orphaned_at FROM database_views WHERE database_id IN ${inSpace} ORDER BY rowid`,
    ),
    layouts: all(`SELECT database_id, version, document FROM database_presentations WHERE database_id IN ${inSpace} ORDER BY rowid`),
    keys: all(`SELECT key, number, current FROM item_keys WHERE page_id IN ${inSpace} ORDER BY rowid`),
    trackers: all(
      "SELECT id, database_id, part FROM trackers JOIN tracker_databases ON tracker_id = id WHERE workspace_id = ? ORDER BY tracker_databases.rowid",
    ),
    steps: all("SELECT steps, failed FROM tracker_setups WHERE workspace_id = ?"),
  };
  const ids = new Map<string, number>();
  return JSON.stringify(found, null, 1).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => `#${ids.get(id) ?? ids.set(id, ids.size).get(id)}`);
}

/** A server with the feature on, for each test. */
export async function prepare() {
  mails = [];
  app = await makeApp(undefined, {}, { mailSender: async (mail) => void mails.push(mail) });
  anna = await setupAdmin(app);
  ok(await anna.patch("/api/auth/me", { locale: "en" }));
  [ada, cleo] = [await person("Ada"), await person("Cleo")];
  ok(await anna.patch("/api/admin/plugins/product_management", { enabled: true }));
  space = await newSpace();
  ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "editor" }));
}
