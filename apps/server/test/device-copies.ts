import { mobileDatabaseRows, type DatabaseData, type DatabaseRow, type MobileDatabaseFrame, type MobileDatabasePage } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import { Client } from "./helpers.js";
import { applyPage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

/** The copies of databases that the iPads of the accounts of the leak matrix keep, and what they have to be: the browser's answer. */

type Json = Record<string, any>;
export type Selection = { rowId?: string; pageId?: string; blockId?: string };
export type Frames = Map<string, MobileDatabaseFrame>;
export const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
export const nothing = { came: [], gone: [] };
export const key = (id: string) => JSON.stringify(["row", id]);
export const of = <T extends MobileDatabaseFrame["type"]>(frames: Frames, type: T) =>
  [...frames.values()].filter((frame): frame is Extract<MobileDatabaseFrame, { type: T }> => frame.type === type);

/** `wait`: lets time go by, as a device may ask for 40 new copies a minute. `whole`: who is sent hidden ids, as they read everything. */
export function deviceCopies(
  app: FastifyInstance,
  tracker: LeakTracker,
  { wait, whole: readsAll }: { wait: () => void; whole: (account: Account) => boolean },
) {
  /** Another iPad of the same person, for a copy to compare with: a device has one of each. */
  const second: Partial<Record<Account, ReturnType<typeof signInDevice>>> = {};
  /** Every answer of somebody with a part is looked through. */
  async function device(account: Account, path: string, query: Record<string, string>, other = false) {
    wait();
    const headers = other
      ? bearer((await (second[account] ??= signInDevice(new Client(app), tracker.client[account]))).access_token)
      : await tracker.device(account);
    app.db.$client.exec("UPDATE mobile_device_sessions SET access_expires_at = absolute_expires_at");
    const answer = await app.inject({ method: "GET", url: `/api/mobile/v1/database/${path}?${new URLSearchParams(query)}`, headers });
    if (!readsAll(account)) withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${account}: ${path} ${JSON.stringify(query)}`);
    return answer;
  }

  /** A copy as a device keeps it. */
  async function copy(account: Account, selection: Selection = {}, databaseId = tracker.page.items, limit = "3") {
    const given = { databaseId, ...selection } as Record<string, string>;
    const whole = async (other = false) => {
      const frames: Frames = new Map();
      let page = ok(await device(account, "projection", { ...given, limit }, other)) as MobileDatabasePage;
      applyPage(frames, page);
      while (page.more) {
        page = ok(await device(account, "projection", { ...given, limit, ...at(page) }, other)) as MobileDatabasePage;
        applyPage(frames, page);
      }
      if (account !== "O" && databaseId === tracker.page.items) expect(page).not.toHaveProperty("propertyRevisions");
      return { frames, page };
    };
    const at = ({ cursor }: MobileDatabasePage) => ({ generation: cursor.generation, position: cursor.position });
    const first = await whole();
    const { frames } = first;
    let { page } = first;
    return {
      frames: () => frames,
      last: () => page,
      ask: () => device(account, "changes", { ...given, limit, ...at(page) }),
      /** The keys of what came and what went. */
      async sync() {
        const told = { came: [] as string[], gone: [] as string[] };
        do {
          page = ok(await device(account, "changes", { ...given, limit, ...at(page) })) as MobileDatabasePage;
          expect(page.replace).toBeUndefined();
          applyPage(frames, page);
          for (const change of page.changes) told[change.op === "remove" ? "gone" : "came"].push(change.key);
        } while (page.more);
        expect(new Map([...frames].sort()), account).toEqual(new Map([...(await whole(true)).frames].sort()));
        return told;
      },
    };
  }
  /** What the browser is sent of the database, of the page a view lies on. */
  async function browser(account: Account, { pageId, blockId }: Selection = {}, databaseId = tracker.page.items) {
    const place = pageId ? `?${new URLSearchParams({ page: pageId, block: blockId! })}` : "";
    return ok(await tracker.client[account].get(`/api/databases/${databaseId}${place}`)).database as DatabaseData;
  }

  return { device, copy, browser };
}

const filled = (values: DatabaseRow["values"]) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null));
/** Row by row and value by value. */
export function sameAsBrowser(frames: Frames, data: DatabaseData, about: string) {
  const [schema] = of(frames, "schema");
  expect(schema!.properties, about).toEqual(data.properties);
  expect([schema!.role, schema!.database], about).toEqual([data.role, { title: data.title, icon: data.icon, locked: data.locked }]);
  const { createIn, accessPropertyId, limits } = data;
  const rights = { createIn: createIn ?? [], ...(accessPropertyId && { accessPropertyId }), ...(limits && { limits }) };
  expect([schema!.part, schema!.rights], about).toEqual(data.partial ? [rights, undefined] : [undefined, createIn || limits ? rights : undefined]);
  expect(
    of(frames, "view").map(({ view }) => view),
    about,
  ).toEqual(data.views);
  const rows = mobileDatabaseRows(frames.values());
  expect(
    rows.map(({ row }) => row.id),
    about,
  ).toEqual(data.rows.map(({ id }) => id));
  const sent = new Set<string>();
  for (const [i, { row, computed }] of rows.entries()) {
    const { values, ...rest } = data.rows[i]!;
    const worked = Object.fromEntries(Object.entries(computed).map(([id, { value }]) => [id, value]));
    expect({ ...row, values: filled({ ...row.values, ...worked }) }, about).toEqual({ ...rest, values: filled(values) });
    for (const { id, type } of data.properties) if (type === "relation") for (const linked of (values[id] as string[] | null) ?? []) sent.add(linked);
    expect(row).not.toHaveProperty("position");
  }
  const related = new Map(of(frames, "relatedRow").map(({ raw, label }) => [raw.id, { ...label, ...(raw.keys && { keys: raw.keys }) }]));
  for (const id of sent) expect(related.get(id), about).toEqual(data.related[id]);
  for (const id of related.keys()) expect(data.related, about).toHaveProperty(id);
  const people = Object.fromEntries(of(frames, "person").map(({ id, name }) => [id, name]));
  expect(people, about).toMatchObject(data.people);
}
