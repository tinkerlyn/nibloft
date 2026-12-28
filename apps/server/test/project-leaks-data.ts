import type { ServerResponse } from "node:http";
import type { DatabaseProperty, PageRole, PropertyConfig, PropertyType } from "@nibloft/shared";
import type { PresentationDocument, PresentationSection, ShowWhen } from "@nibloft/shared/presentation";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { createApiToken } from "../src/api-tokens.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { groupMembers, groups, pageGroupPermissions, pagePermissions } from "../src/db/schema.js";
import { insertUser } from "../src/users.js";
import { Client, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import type { Account } from "./project-leaks-matrix.js";

/** In every title, name and text that G, E, V, S and H must never see. */
export const SECRET = "HIDDEN";

type Rows = "a" | "b" | "unshared" | "empty" | "inA" | "alone" | "plain" | "moved" | "inB" | "none" | "two" | "sprint" | "elsewhere" | "notShared";
type Pages = Rows | "projects" | "items" | "sprints" | "notes" | "reports" | "below" | "belowB" | "template" | "report" | "noReport";
const COLUMNS = {
  project: "Project",
  id: "ID",
  area: "Area",
  labels: "Labels",
  ofB: `${SECRET} column of B`,
  estimate: "Estimate",
  sprint: "Sprint",
  lead: "Lead",
  parent: "parent",
  children: "children",
  blockedBy: "blockedBy",
  blocks: "blocks",
  blockers: "Blockers",
  effort: "Effort of blockers",
  areas: "Areas of blockers",
  names: "Names of blockers",
  ofBlockers: "Texts of blockers",
  text: "Blocked by, as text",
  progress: "Children done",
} as const;

export type LeakTracker = Awaited<ReturnType<typeof makeLeakTracker>>;

/**
 * The tracker of the leak matrix: projects A and B, one nobody has a share of and one shared and empty; items of them that
 * link to each other, in no project and in two; an item moved from B to A; a second database with a row shared alone; and one
 * that links to the items, which E and G read as a whole.
 * With the seven accounts and their shares. The access column isn't set yet: `followProjects` does that.
 */
export async function makeLeakTracker(app: FastifyInstance) {
  const owner = await setupAdmin(app);
  const make = async (url: string, body: unknown, method = "POST") => {
    const answer = await owner.request(method, url, body);
    if (answer.statusCode !== 200) throw new Error(`${method} ${url}: ${answer.body}`);
    return answer.json();
  };
  const workspaceId = (await make("/api/workspaces", { name: `${SECRET} space` })).workspace.id as string;
  const page = {} as Record<Pages, string>;
  const database = async (title: string) => (await make("/api/databases", { workspaceId, title })).database.id as string;
  const add = async (databaseId: string, name: string, type: PropertyType, config: PropertyConfig = {}, twoWay = false) =>
    (await make(`/api/databases/${databaseId}/properties`, { name, type, config, twoWay })).property.id as string;
  const row = async (databaseId: string, title: string, values = {}) => (await make(`/api/databases/${databaseId}/rows`, { title, values })).row.id as string;
  const option = (id: string, name: string, when?: ShowWhen) => ({ id, name, color: "gray" as const, ...(when && { when }) });

  page.projects = await database("Projects");
  page.sprints = await database(`${SECRET} sprints`);
  page.items = await database("Items");
  page.notes = await database("Notes");
  const { items, projects } = page;
  await add(items, COLUMNS.project, "relation", { databaseId: projects }, true);
  await add(items, COLUMNS.id, "unique_id");
  // The names below are those of options that only later get a condition (C21): written into the settings afterwards.
  const areas = [
    option("everywhere", "Offered everywhere"),
    option("of-a", "Offered in A"),
    option("of-b", `${SECRET} option of B`),
    option("used", "Used in A"),
  ];
  const labels = [option("label", "Used label"), option("label-b", `${SECRET} label`)];
  await add(items, COLUMNS.area, "select", { options: areas });
  await add(items, COLUMNS.labels, "multi_select", { options: labels });
  await add(items, COLUMNS.ofB, "text");
  await add(items, COLUMNS.estimate, "number");
  await add(items, COLUMNS.sprint, "relation", { databaseId: page.sprints }, true);
  await add(items, COLUMNS.lead, "person");
  await make(`/api/databases/${items}/structure`, { subItems: true, dependencies: true }, "PUT");
  const read = async () => (await make(`/api/databases/${items}/properties`, undefined, "GET")).properties as DatabaseProperty[];
  const idsOf = (properties: DatabaseProperty[]) =>
    Object.fromEntries(
      Object.entries(COLUMNS).map(([key, name]) => [key, properties.find((property) => (property.config.role ?? property.name) === name)?.id]),
    ) as Record<keyof typeof COLUMNS, string>;
  let column = idsOf(await read());
  const title = (await read())[0]!.id;
  const { blockedBy, children } = column;
  const blockedName = (await read()).find(({ id }) => id === blockedBy)!.name;
  await add(items, COLUMNS.blockers, "rollup", { relationPropertyId: blockedBy, targetPropertyId: title, rollupFunction: "count_all" });
  await add(items, COLUMNS.effort, "rollup", { relationPropertyId: blockedBy, targetPropertyId: column.estimate, rollupFunction: "sum" });
  await add(items, COLUMNS.areas, "rollup", { relationPropertyId: blockedBy, targetPropertyId: column.area, rollupFunction: "show_original" });
  await add(items, COLUMNS.names, "rollup", { relationPropertyId: blockedBy, targetPropertyId: title, rollupFunction: "show_original" });
  // The layout below has the column it shows for B alone.
  await add(items, COLUMNS.ofBlockers, "rollup", { relationPropertyId: blockedBy, targetPropertyId: column.ofB, rollupFunction: "count_all" });
  await add(items, COLUMNS.text, "formula", { expression: `format(length(prop("${blockedName}"))) + ": " + join(prop("${blockedName}"), ", ")` });
  await add(items, COLUMNS.progress, "rollup", { relationPropertyId: children, targetPropertyId: column.estimate, rollupFunction: "sum" });
  column = idsOf(await read());
  expect(Object.values(column).filter(Boolean)).toHaveLength(Object.keys(COLUMNS).length);
  await make(`/api/databases/${items}/properties/${column.project}/meaning`, { single: true }, "PUT");

  const key = await add(projects, "Key", "text");
  const numberBy = { relationPropertyId: column.project, keyPropertyId: key, prefix: `${SECRET}P` };
  await make(`/api/databases/${items}/properties/${column.id}/meaning`, { numberBy }, "PUT");
  page.a = await row(projects, "Project A", { [key]: "A" });
  page.b = await row(projects, `${SECRET} project B`, { [key]: `${SECRET}B` });
  page.unshared = await row(projects, `${SECRET} project without shares`);
  page.empty = await row(projects, "Empty project");
  page.sprint = await row(page.sprints, `${SECRET} sprint`);
  const item = (name: string, project: string | null, values: Partial<Record<keyof typeof COLUMNS, unknown>> = {}) =>
    row(items, name, {
      ...(project && { [column.project]: [project] }),
      ...Object.fromEntries(Object.entries(values).map(([key, value]) => [column[key as keyof typeof COLUMNS], value])),
    });
  const ids = { O: await owner.id() } as Record<Account, string>;
  page.inB = await item(`${SECRET} item of B`, page.b, { estimate: 1000, area: "of-b", labels: ["label-b"], ofB: `${SECRET} text`, lead: [ids.O] });
  page.none = await item(`${SECRET} item in no project`, null, { estimate: 100 });
  page.two = await item(`${SECRET} item in two projects`, null, { estimate: 100 });
  page.plain = await item("Plain item", page.a, { estimate: 3, area: "used", labels: ["label"] });
  // The same in both: of A, blocked by one item of A and by hidden ones, below a hidden one, and with a hidden child.
  const linked = {
    estimate: 5,
    area: "used",
    sprint: [page.sprint],
    parent: [page.none],
    blockedBy: [page.plain, page.inB, page.two],
    children: [page.inB, page.plain],
  };
  page.inA = await item("Item of A", page.a, linked);
  page.alone = await item("Item shared alone", page.a, { ...linked, children: [], blocks: [page.none] });
  page.moved = await item("Item moved to A", page.b, { area: "of-b", estimate: 7 });
  await make(`/api/pages/${page.moved}/comments`, { body: `${SECRET} comment from B` });
  page.below = await owner.createPage(workspaceId, "Below", page.inA);
  page.belowB = await owner.createPage(workspaceId, `${SECRET} page below B`, page.inB);
  page.template = (await make(`/api/databases/${items}/templates`, {})).template.id;
  page.elsewhere = await row(page.notes, "Note shared alone");
  page.notShared = await row(page.notes, `${SECRET} note`);

  page.reports = await database("Reports");
  const itemsOf = await add(page.reports, "Items", "relation", { databaseId: items });
  await add(page.reports, "Effort", "rollup", { relationPropertyId: itemsOf, targetPropertyId: column.estimate, rollupFunction: "sum" });
  await add(page.reports, "Areas", "rollup", { relationPropertyId: itemsOf, targetPropertyId: column.area, rollupFunction: "show_original" });
  page.report = await row(page.reports, "Report", { [itemsOf]: [page.inB, page.plain, page.none] });
  page.noReport = await row(page.reports, "Report about nothing", { [itemsOf]: [page.two] });

  const sqlite = app.db.$client;
  const cell = sqlite.prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?");
  // As an older version may have left it.
  cell.run(column.project, JSON.stringify([page.a, page.b]), page.two);
  cell.run(column.project, JSON.stringify([page.a]), page.template);
  // Settings of packages to come, as they will be stored. The option used in A was made for B, and stayed in the cells.
  const inB: ShowWhen = { propertyId: column.project, isAnyOf: [page.b] };
  const settings = (id: string, change: object) =>
    sqlite.prepare("UPDATE database_properties SET config = json_patch(config, ?) WHERE id = ?").run(JSON.stringify(change), id);
  const when: Record<string, ShowWhen> = { "of-a": { ...inB, isAnyOf: [page.a, page.b] }, "of-b": inB, used: inB };
  settings(column.area, { options: areas.map((one) => ({ ...one, ...(when[one.id] && { when: when[one.id] }) })) });
  settings(column.labels, { options: [labels[0], { ...labels[1], when: { propertyId: column.area, isAnyOf: ["of-b"] } }] });
  const section = (id: string, extra: object = {}): PresentationSection => ({ id, kind: "text", title: "", folded: false, ...extra }) as PresentationSection;
  const document: PresentationDocument = {
    format: 1,
    layouts: [
      { id: "of-b", name: `${SECRET} layout`, when: inB, tabs: [{ id: "b", name: `${SECRET} tab`, main: [section("b")], side: [] }] },
      {
        id: "general",
        name: "General",
        tabs: [
          {
            id: "main",
            name: "Main",
            main: [
              section("fields", { kind: "properties", items: [column.area, column.ofB].map((propertyId) => ({ propertyId, show: "always" })) }),
              section("text"),
              section("only-b", { kind: "links", title: `${SECRET} section`, when: inB }),
            ],
            side: [],
          },
          { id: "secret", name: `${SECRET} tab`, main: [section("again", { kind: "links", when: inB })], side: [] },
        ],
      },
    ],
    properties: { [column.ofB]: inB, [column.estimate]: { ...inB, isAnyOf: [page.b, page.a] } },
  };
  await make(`/api/databases/${items}/presentation`, { baseVersion: 0, document }, "PUT");

  for (const account of ["G", "E", "V", "S", "T", "H"] as const)
    ids[account] = app.db.transaction((tx) =>
      insertUser(tx, {
        name: `Account ${account}`,
        email: `${account}@example.test`,
        role: account === "G" ? "guest" : "member",
        locale: "en",
        passwordHash: "fixture",
      }),
    ).id;
  const share = (account: Account, pageId: string, role: PageRole) => void app.db.insert(pagePermissions).values({ pageId, userId: ids[account], role }).run();
  for (const id of [page.a, page.empty]) {
    share("G", id, "commenter");
    share("E", id, "editor");
    share("V", id, "viewer");
  }
  share("S", page.alone, "editor");
  for (const id of [projects, items]) share("T", id, "viewer");
  share("T", page.a, "editor");
  for (const account of ["E", "S"] as const) share(account, page.elsewhere, "editor");
  share("E", page.reports, "editor");
  share("G", page.reports, "viewer");
  app.db.insert(groups).values({ id: "of-a", name: "Of A" }).run();
  app.db.insert(groupMembers).values({ groupId: "of-a", userId: ids.H }).run();
  app.db.insert(pageGroupPermissions).values({ pageId: page.a, groupId: "of-a", role: "editor" }).run();

  const client = {} as Record<Account, Client>;
  for (const [account, id] of Object.entries(ids) as [Account, string][]) {
    client[account] = new Client(app);
    client[account].cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  }
  // One each: signing in has a limit.
  const devices: Partial<Record<Account, ReturnType<typeof signInDevice>>> = {};
  const hidden = ["b", "unshared", "sprint", "inB", "none", "two", "belowB", "notShared"] as const;

  return {
    app,
    workspaceId,
    ids,
    page,
    column,
    document,
    client,
    /** Ids that no answer for G, E, V, S and H holds, whatever they ask for. */
    hiddenIds: [...hidden.map((name) => page[name]), column.ofB, "of-b", "label-b"],
    share,
    unshare: (account: Account, pageId: string) =>
      void sqlite.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(pageId, ids[account]),
    /** Lets access to the items follow their project. The item that came from B enters A after that. */
    async followProjects() {
      usePartialDatabases();
      app.db.transaction((tx) => setAccessColumn(tx, ids.O, items, column.project));
      await make(`/api/databases/${items}/rows/${page.moved}`, { values: { [column.project]: [page.a] } }, "PATCH");
    },
    async rowOf(account: Account, id: string, databaseId = items) {
      return client[account].get(`/api/databases/${databaseId}/rows/${id}`);
    },
    /** The account's iPad, signed in like any other. */
    async device(account: Account) {
      return bearer((await (devices[account] ??= signInDevice(new Client(app), client[account]))).access_token);
    },
    /** The answer an assistant gets that is connected with a token of the account. */
    async assistant(account: Account, name: string, input: object) {
      const { token } = createApiToken(app.db, ids[account], { name: "Assistant", workspaceIds: [workspaceId], readOnly: false, expiresInDays: null });
      return app.inject({
        method: "POST",
        url: "/mcp",
        headers: { ...bearer(token), accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
      });
    },
    /** What the server tells an open window of the account, from now on. */
    stream(account: Account) {
      const got: string[] = [];
      app.liveEvents.flush();
      const connection = app.liveEvents.connect(ids[account], {
        write: (chunk: string) => got.push(chunk) > 0,
        end() {},
        destroy() {},
      } as unknown as ServerResponse);
      app.liveEvents.flush();
      got.length = 0;
      return {
        connection,
        heard() {
          app.liveEvents.flush();
          return got.splice(0);
        },
      };
    },
  };
}

/** Fails if an answer holds the text or the id of anything hidden, also inside JSON that is a text itself. */
export function withoutTrace(tracker: Pick<LeakTracker, "hiddenIds">, body: string, place: string) {
  expect(body.includes(SECRET) ? body : "", place).toBe("");
  for (const id of tracker.hiddenIds) expect(body.includes(id) && (id.length > 12 || body.includes(`"${id}"`)) ? `${id} in ${body}` : "", place).toBe("");
}

/** Reads as somebody, and looks through every answer. */
export function searched(tracker: LeakTracker, account: Account): Client {
  const client = tracker.client[account];
  const request = async (method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<LightMyRequestResponse> => {
    const answer = await client.request(method, url, body, headers);
    withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${account}: ${method} ${url}`);
    return answer;
  };
  return Object.assign(Object.create(client) as Client, { request });
}
