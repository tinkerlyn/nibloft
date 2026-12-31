import { randomUUID } from "node:crypto";
import { applyView, mobileDatabaseSectionSchema, type DatabaseData, type DatabaseViewInfo } from "@nibloft/shared";
import type { PresentationSection } from "@nibloft/shared/presentation";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, searched, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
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
  // The item that came from B still had an option of it, which its readers would then know.
  ok(await client.O.patch(`/api/databases/${items}/rows/${page.moved}`, { values: { [column.area]: null } }));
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
] as const)("a device is told of a section what the browser is, if they read all of the items, and nothing that is hidden, with access to a part switched %s", async (_, on) => {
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
        // A device has no copy of a part yet: what the browser shows of it is in the test below.
        if (whole || !on) expect(here.statusCode, `${account}: ${section}`).toBe(there.statusCode);
        if (here.statusCode === 200) {
          expect(mobileDatabaseSectionSchema.parse(here.json())).toEqual({ view: (there.json().database as DatabaseData).views[0] });
          told.add(section);
        } else refusals.add(`${here.statusCode} ${here.body}`);
        const shown = { property: column.sprint, viewId: section === "own" ? own : made, page: at, section };
        const groups = await onDevice(account, `/api/mobile/v1/database/groups?${query({ databaseId: items, ...shown })}`);
        const inBrowser = await client[account].get(`/api/databases/${items}/groups?${query(shown)}`);
        if (whole || !on || section === "nothing") expect([groups.statusCode, groups.body], `${account}: groups of ${section}`).toEqual([inBrowser.statusCode, inBrowser.body]);
        if (!whole) for (const { headers, body } of [here, groups]) withoutTrace(tracker, `${JSON.stringify(headers)}\n${body}`, `${account}: ${section}`);
      }
    // With a part of the items there is no section, refused like one that never was.
    expect([...told], account).toEqual(whole ? ["own", "made"] : []);
    expect(refusals.size, account).toBe(1);
  }
});

it("a section shows somebody with a part their items in the browser, in a view that names nothing hidden", async () => {
  usePartialDatabases();
  const { column, page } = tracker;
  const { items } = page;
  const url = (at: string, section: string) => `/api/databases/${items}?${query({ page: at, section })}`;
  // One more view made for the section, of which everything can be told but the order of its groups.
  const owner = { pageId: page.projects, blockId: "told" };
  const told = ok(await tracker.client.O.post(`/api/databases/${items}/views`, { name: "By sprint", type: "board", owner })).view.id as string;
  ok(await tracker.client.O.patch(`/api/databases/${items}/views/${told}`, { config: { groupBy: column.sprint, groupOrder: [page.sprint, ""] } }));
  const { version, document } = ok(await tracker.client.O.get(`/api/databases/${page.projects}/presentation`));
  const section = { ...document.layouts[0].tabs[0].main[1], id: "told", title: "Items", viewId: told };
  const main = [...document.layouts[0].tabs[0].main, section];
  const next = { ...document, layouts: [{ ...document.layouts[0], tabs: [{ ...document.layouts[0].tabs[0], main }] }] };
  ok(await tracker.client.O.put(`/api/databases/${page.projects}/presentation`, { baseVersion: version, document: next }));

  for (const account of ["G", "E", "V", "H"] as const) {
    const client = searched(tracker, account);
    const unknown = (await client.get(url(page.a, "nothing"))).body;
    for (const at of [page.b, randomUUID()]) expect((await client.get(url(at, "own"))).body).toBe(unknown);
    // Of the database's own view, and of one that names a hidden project, there is a plain table, the same for both.
    const plain: DatabaseViewInfo = { id: "", name: "", type: "table", config: {}, position: 0 };
    for (const id of ["own", "made", "told"]) {
      const data = ok(await client.get(url(page.a, id))).database as DatabaseData;
      expect(data.views, `${account}: ${id}`).toEqual([id === "told" ? expect.objectContaining({ id: told, name: "By sprint", type: "board" }) : { ...plain, config: { columns: expect.anything() } }]);
      expect(data.linked).toEqual({ pageId: page.a, blockId: id, canEditViews: false, section: { shared: false, within: column.project } });
      expect(data.views[0]!.config.groupOrder ?? null).toEqual(id === "told" ? [""] : null);
      expect(data.rows).toHaveLength(4);
      const shown = applyView({ ...data, me: tracker.ids[account], page: page.a, within: column.project }, data.views[0]!.config, new Date());
      expect(shown).toHaveLength(4);
    }
    // By their ids, the first two are views that don't exist; the third is there in its section alone.
    const groups = async (section: string, viewId: string) => client.get(`/api/databases/${items}/groups?${query({ property: column.sprint, viewId, page: page.a, section })}`);
    const invented = await groups("own", randomUUID());
    expect(invented.statusCode).toBe(404);
    for (const [at, id] of [["own", own], ["made", made], ["own", told]] as const) expect((await groups(at, id)).body).toBe(invented.body);
    expect(ok(await groups("told", told)).rows).toEqual([]);
    expect((await client.get(`/api/databases/${items}/export?${query({ page: page.a, section: "told", viewId: told })}`)).statusCode).toBe(200);
    for (const id of [own, made]) expect((await client.get(`/api/databases/${items}/export?${query({ page: page.a, section: "own", viewId: id })}`)).statusCode).toBe(404);
  }
  // One item alone opens neither.
  expect((await searched(tracker, "S").get(url(page.a, "told"))).statusCode).toBe(404);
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

it("whoever has a part of the items hears of a change to their section, and whoever has a single one is told of none", async () => {
  usePartialDatabases();
  const { client, page } = tracker;
  const change = async (databaseId: string, edit: (document: any) => object) => {
    const { version, document } = ok(await client.O.get(`/api/databases/${databaseId}/presentation`));
    ok(await client.O.put(`/api/databases/${databaseId}/presentation`, { baseVersion: version, document: edit(document) }));
  };
  const { heard, connection } = tracker.stream("V");
  await change(page.projects, (document) => {
    const next = structuredClone(document);
    next.layouts[0].tabs[0].main.find((section: any) => section.id === "own").title = "Work";
    return next;
  });
  expect(heard().join("")).toContain(`"presentation"`);
  connection.disconnect();

  const section = { id: "items", kind: "view", title: "HIDDEN section", folded: false, databaseId: page.items, viewId: own };
  const text = { id: "text", kind: "text", title: "", folded: false };
  await change(page.notes, () => ({ format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section, text], side: [] }] }], properties: {} }));
  expect((await searched(tracker, "S").get(`/api/pages/${page.elsewhere}`)).statusCode).toBe(200);
});
