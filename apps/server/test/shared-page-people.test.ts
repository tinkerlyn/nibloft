import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * What somebody a single page is shared with learns of the other people in its space. Two readers get the same page:
 * Eva, an ordinary account outside the space, and Gina, a guest. Everyone else must stay unknown to them.
 *
 *   Clients (shared with Hana)      not readable
 *     Project (shared with Eva, Gina, Paul)
 *       Notes (shared with Nora)
 *     Rival (shared with Otto)      not readable
 *   Tasks, a database: First (shared with Eva, Gina), Second (shared with Otto)
 */
let app: FastifyInstance;
let owner: Client;
let anon: Client;
let space: string;
let clients: string;
let project: string;
let notes: string;
let rival: string;
let database: string;
let first: string;
const people: Record<"Mia" | "Eva" | "Gina" | "Hana" | "Paul" | "Nora" | "Otto" | "Gus" | "Sam", Client> = {} as never;
const ids: Record<keyof typeof people, string> = {} as never;
const readers = ["Eva", "Gina"] as const;
/** Members of the space, and people whose pages the readers can't open. */
const hidden = ["Mia", "Hana", "Otto", "Gus"] as const;

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}
const share = async (pageId: string, name: keyof typeof people, role = "editor", by = owner) =>
  ok(await by.put(`/api/pages/${pageId}/shares`, { userId: ids[name], role }));
const directory = async (name: keyof typeof people) =>
  ok(await people[name].get("/api/users"))
    .users.map((u: { name: string }) => u.name)
    .sort();
const device = async (name: keyof typeof people) => bearer((await signInDevice(anon, people[name])).access_token);

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  for (const name of ["Mia", "Eva", "Gina", "Hana", "Paul", "Nora", "Otto", "Gus", "Sam"] as const) {
    people[name] = await inviteUser(app, owner, { name, email: `${name.toLowerCase()}@example.test`, password: "passphrase" });
    ids[name] = await people[name].id();
  }
  app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(ids.Gina);
  space = ok(await owner.post("/api/workspaces", { name: "Studio" })).workspace.id;
  ok(await owner.put(`/api/workspaces/${space}/members`, { userId: ids.Mia, role: "editor" }));
  const crew = ok(await owner.post("/api/admin/groups", { name: "Crew" })).group.id;
  ok(await owner.put(`/api/admin/groups/${crew}/members`, { userId: ids.Gus }));
  ok(await owner.put(`/api/workspaces/${space}/groups`, { groupId: crew, role: "viewer" }));

  clients = await owner.createPage(space, "Clients, confidential");
  project = await owner.createPage(space, "Project", clients);
  notes = await owner.createPage(space, "Notes", project);
  rival = await owner.createPage(space, "Rival", clients);
  database = ok(await owner.post("/api/databases", { workspaceId: space, title: "Tasks" })).database.id;
  first = ok(await owner.post(`/api/databases/${database}/rows`, { title: "First", values: {} })).row.id;
  const second = ok(await owner.post(`/api/databases/${database}/rows`, { title: "Second", values: {} })).row.id;

  await share(clients, "Hana", "viewer");
  await share(rival, "Otto");
  await share(second, "Otto");
  await share(project, "Paul", "viewer");
  await share(notes, "Nora", "viewer");
});

describe.each(readers)("the people %s sees with one shared page", (reader) => {
  it("are those of that page and who shared it, on the web and on the device", async () => {
    expect(await directory(reader)).toEqual([reader]);
    await share(project, reader);
    const expected = ["Boris", "Paul", reader].sort();
    expect(await directory(reader)).toEqual(expected);
    const answer = (await people[reader].get("/api/users")).body;
    for (const name of [...hidden, "Nora"] as const) {
      expect(answer).not.toContain(ids[name]);
      expect(answer).not.toContain(`${name.toLowerCase()}@example.test`);
    }
    const auth = await device(reader);
    const assignees = ok(await anon.request("GET", `/api/mobile/v1/personal/tasks/assignees?pageId=${project}`, undefined, auth));
    expect(assignees.users.map((u: { name: string }) => u.name).sort()).toEqual(expected);
    await share(project, reader, "commenter");
    const said = ok(await anon.request("GET", `/api/mobile/v1/personal/comments/people?pageId=${project}`, undefined, auth));
    expect(said.users.map((u: { name: string }) => u.name).sort()).toEqual(expected);
    // From a page below, the people of every page above it that the reader can open.
    await share(notes, reader);
    expect(await directory(reader)).toEqual([...expected, "Nora"].sort());
  });

  it("are those of a single shared row, on the web and in the device's person cells", async () => {
    await share(first, reader);
    expect(await directory(reader)).toEqual(["Boris", reader].sort());
    const auth = await device(reader);
    const cells = ok(await anon.request("GET", `/api/mobile/v1/database/people?databaseId=${database}&rowId=${first}`, undefined, auth));
    expect(cells.users.map((u: { name: string }) => u.name).sort()).toEqual(["Boris", reader].sort());
  });

  it("are gone with the page: share taken back, page in the trash", async () => {
    await share(project, reader);
    ok(await owner.delete(`/api/pages/${clients}`));
    expect(await directory(reader)).toEqual([reader]);
    ok(await owner.post(`/api/pages/${clients}/restore`));
    expect(await directory(reader)).toContain("Paul");
    ok(await owner.delete(`/api/pages/${project}/shares/${ids[reader]}`));
    expect(await directory(reader)).toEqual([reader]);
  });
});

it("a page shared with a group shows its members each other, who shared it and the page's own people, not the space", async () => {
  const group = ok(await owner.post("/api/admin/groups", { name: "Reviewers" })).group.id;
  for (const name of ["Eva", "Sam"] as const) ok(await owner.put(`/api/admin/groups/${group}/members`, { userId: ids[name] }));
  expect(await directory("Eva")).toEqual(["Eva", "Sam"]);
  ok(await owner.put(`/api/pages/${project}/group-shares`, { groupId: group, role: "viewer" }));
  expect(await directory("Eva")).toEqual(["Boris", "Eva", "Paul", "Sam"]);
});

it("a member of the space still sees everybody in it and everybody its pages are shared with", async () => {
  await share(project, "Eva");
  await share(project, "Gina");
  expect(await directory("Mia")).toEqual(["Boris", "Eva", "Gina", "Gus", "Hana", "Mia", "Nora", "Otto", "Paul"]);
});

it("asks the database as often for forty shared pages as for one", async () => {
  const count = async () => {
    const { knownUserIds } = await import("../src/users.js");
    const all = app.db.all.bind(app.db);
    const prepare = app.db.$client.prepare.bind(app.db.$client);
    let queries = 0;
    app.db.$client.prepare = ((source: string) => (queries++, prepare(source))) as typeof app.db.$client.prepare;
    try {
      knownUserIds(app.db, { id: ids.Eva, role: "member" });
    } finally {
      app.db.$client.prepare = prepare;
      app.db.all = all;
    }
    return queries;
  };
  await share(project, "Eva");
  // Statements that are prepared once and kept are not counted.
  await count();
  const one = await count();
  expect(one).toBeGreaterThan(0);
  for (let i = 0; i < 40; i++) await share(await owner.createPage(space, `Page ${i}`, clients), "Eva", "viewer");
  expect(await count()).toBe(one);
});

describe("who has access", () => {
  it.each(readers)("names to %s nobody from a page above that they can't open, and not that page", async (reader) => {
    const group = ok(await owner.post("/api/admin/groups", { name: "Hidden group" })).group.id;
    ok(await owner.put(`/api/admin/groups/${group}/members`, { userId: ids.Otto }));
    ok(await owner.put(`/api/pages/${clients}/group-shares`, { groupId: group, role: "viewer" }));
    await share(project, reader);
    const web = await people[reader].get(`/api/pages/${notes}/shares`);
    const mobile = await anon.request("GET", `/api/pages/${notes}/shares`, undefined, await device(reader));
    for (const answer of [web, mobile]) {
      const { shares, groupShares } = ok(answer);
      expect(shares.map((s: { name: string }) => s.name).sort()).toEqual(["Nora", "Paul", reader].sort());
      expect(shares.find((s: { name: string }) => s.name === "Paul").inheritedFrom).toEqual({ id: project, title: "Project" });
      expect(groupShares).toEqual([]);
      for (const secret of [clients, "confidential", "Hidden group", ids.Hana, "Hana"]) expect(answer.body).not.toContain(secret);
    }
    // Somebody who can open the page above still reads it all.
    const all = ok(await people.Mia.get(`/api/pages/${notes}/shares`));
    expect(all.shares.find((s: { name: string }) => s.name === "Hana").inheritedFrom).toEqual({ id: clients, title: "Clients, confidential" });
    expect(all.groupShares).toHaveLength(1);
  });

  it("nor to somebody who manages the page alone", async () => {
    await share(project, "Eva", "full");
    const { body } = await people.Eva.get(`/api/pages/${project}/shares`);
    for (const secret of [clients, "confidential", "Hana"]) expect(body).not.toContain(secret);
  });
});

it("the activity of a token has no id of a page that can no longer be read, nor of one that is gone", async () => {
  await share(project, "Eva");
  const mine = ok(await people.Eva.get("/api/workspaces")).workspaces[0].id as string;
  const own = await people.Eva.createPage(mine, "Mine");
  const deleted = await people.Eva.createPage(mine, "Deleted");
  const { recordActivity } = await import("../src/api-tokens.js");
  for (const pageId of [project, own, deleted]) recordActivity(app.db, { userId: ids.Eva, agent: "Script", action: "page.update", pageId });
  const activity = async () => {
    const response = await people.Eva.get("/api/tokens/activity");
    const list = ok(response).activity as { pageId: string | null; pageTitle: string | null; pageIcon: string | null }[];
    return { body: response.body, pages: list.map(({ pageId, pageTitle }) => ({ pageId, pageTitle })) };
  };
  expect((await activity()).pages).toContainEqual({ pageId: project, pageTitle: "Project" });
  ok(await owner.delete(`/api/pages/${project}/shares/${ids.Eva}`));
  app.db.$client.prepare("DELETE FROM pages WHERE id = ?").run(deleted);
  const after = await activity();
  expect(after.body).not.toContain(project);
  expect(after.pages).toHaveLength(3);
  expect(after.pages).toContainEqual({ pageId: own, pageTitle: "Mine" });
  // Hidden and deleted read alike.
  expect(after.pages.filter((p) => p.pageId === null)).toEqual([
    { pageId: null, pageTitle: null },
    { pageId: null, pageTitle: null },
  ]);
});
