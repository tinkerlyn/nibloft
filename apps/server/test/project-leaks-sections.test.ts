import { randomUUID } from "node:crypto";
import { mobileDatabaseSectionSchema, type DatabaseData, type DatabaseViewInfo } from "@nibloft/shared";
import type { PresentationSection } from "@nibloft/shared/presentation";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

/**
 * The tracker of the leak matrix, with views of its items on the pages of its projects: what the seven accounts are told of
 * them on a device and in their browser. In a file of its own, as it changes the layout of the projects.
 */

let app: FastifyInstance;
let tracker: LeakTracker;
let own: string;
let made: string;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};

beforeAll(async () => {
  app = await makeApp();
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  const { client, column, page } = tracker;
  const { items, projects } = page;
  own = (ok(await client.O.get(`/api/databases/${items}`)).database as DatabaseData).views[0]!.id;
  // Made for the section: in the order of a hidden sprint, and with a condition that names a hidden project.
  const owner = { pageId: projects, blockId: "made" };
  made = ok(await client.O.post(`/api/databases/${items}/views`, { name: "HIDDEN view", type: "board", owner })).view.id;
  const filters = [{ propertyId: column.project, operator: "contains", rowIds: [page.b] }];
  ok(await client.O.patch(`/api/databases/${items}/views/${made}`, { config: { groupBy: column.sprint, groupOrder: [page.sprint], filters } }));
  const view = (id: string, viewId: string): PresentationSection => ({ id, kind: "view", title: "HIDDEN section", folded: false, databaseId: items, viewId, within: column.project });
  const main: PresentationSection[] = [view("own", own), view("made", made), { id: "text", kind: "text", title: "", folded: false }];
  const { version } = ok(await client.O.get(`/api/databases/${projects}/presentation`));
  const document = { format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main, side: [] }] }], properties: {} };
  ok(await client.O.put(`/api/databases/${projects}/presentation`, { baseVersion: version, document }));
});
afterAll(() => app.close());

const onDevice = async (account: Account, url: string) => app.inject({ method: "GET", url, headers: await tracker.device(account) });
const query = (given: Record<string, string>) => new URLSearchParams(given).toString();

it.each([
  ["off", false],
  ["on", true],
] as const)("a device is told of a section what the browser is, and nothing that is hidden, with access to a part switched %s", async (_, on) => {
  usePartialDatabases(on);
  const { client, column, page } = tracker;
  const { items } = page;
  for (const account of ["G", "E", "V", "S", "H", "T", "O"] as const) {
    const whole = account === "T" || account === "O";
    const told = new Set<string>();
    const refusals = new Set<string>();
    for (const at of [page.a, page.b, page.empty, page.inA, randomUUID()])
      for (const section of ["own", "made", "nothing"]) {
        const here = await onDevice(account, `/api/mobile/v1/database/section?${query({ databaseId: items, page: at, section })}`);
        const there = await client[account].get(`/api/databases/${items}?${query({ page: at, section })}`);
        expect(here.statusCode, `${account}: ${section}`).toBe(there.statusCode);
        if (here.statusCode === 200) {
          expect(mobileDatabaseSectionSchema.parse(here.json())).toEqual({ view: (there.json().database as DatabaseData).views[0] });
          told.add(section);
        } else refusals.add(`${here.statusCode} ${here.body}`);
        const shown = { property: column.sprint, viewId: section === "own" ? own : made, page: at, section };
        const groups = await onDevice(account, `/api/mobile/v1/database/groups?${query({ databaseId: items, ...shown })}`);
        const inBrowser = await client[account].get(`/api/databases/${items}/groups?${query(shown)}`);
        expect([groups.statusCode, groups.body], `${account}: groups of ${section}`).toEqual([inBrowser.statusCode, inBrowser.body]);
        if (!whole) for (const { headers, body } of [here, groups]) withoutTrace(tracker, `${JSON.stringify(headers)}\n${body}`, `${account}: ${section}`);
      }
    // With a part of the items there is no section, refused like one that never was.
    expect([...told], account).toEqual(whole ? ["own", "made"] : []);
    expect(refusals.size, account).toBe(1);
  }
});

it("the settings of a view made for a section name no row that its reader can't open", async () => {
  const { page } = tracker;
  const config = async (account: Account) => {
    const answer = ok(await onDevice(account, `/api/mobile/v1/database/section?${query({ databaseId: page.items, page: page.a, section: "made" })}`));
    return (answer.view as DatabaseViewInfo).config;
  };
  expect(await config("O")).toMatchObject({ groupOrder: [page.sprint] });
  // T reads every item, and no sprint.
  expect(JSON.stringify(await config("T"))).not.toContain(page.sprint);
});

it("a section is there for nobody without a device's session", async () => {
  const url = `/api/mobile/v1/database/section?${query({ databaseId: tracker.page.items, page: tracker.page.a, section: "own" })}`;
  expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
  expect((await tracker.client.O.get(url)).statusCode).toBe(401);
});
