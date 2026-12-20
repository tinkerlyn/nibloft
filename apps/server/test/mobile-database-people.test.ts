import { randomBytes } from "node:crypto";
import {
  mobileCommandResultsSchema,
  mobileCommandRevisionSchema,
  mobileDatabasePeopleSchema,
  moveToGroup,
  newRowValues,
  type DatabaseProperty,
  type MobileCommandTarget,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { pages, users } from "../src/db/schema.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * The device's person directory for a database (archive issue 270) is the browser person picker's list
 * (GET /api/users) for the same account, read only by someone who can edit the database or the shared row.
 */

const ROUTE = "/api/mobile/v1/database/people";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let team: string;
let other: string;
let database: string;
let otherDatabase: string;
let person: string;
let firstRow: string;
let secondRow: string;
const people: Record<"editor" | "viewer" | "crew" | "guest" | "outsider" | "colleague" | "disabled" | "recruit", Client> = {} as never;
const ids: Record<keyof typeof people | "admin", string> = {} as never;

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}
const account = (name: string) => inviteUser(app, admin, { name, email: name.split(" ")[0]!.toLowerCase() + "@example.test", password: "passphrase" });
const device = async (client: Client) => bearer((await signInDevice(anon, client)).access_token);
const read = (headers: Record<string, string>, query: Record<string, string>, etag?: string) =>
  anon.request("GET", `${ROUTE}?${new URLSearchParams(query)}`, undefined, { ...headers, ...(etag && { "if-none-match": etag }) });
const directory = (response: LightMyRequestResponse) => mobileDatabasePeopleSchema.parse(ok(response));
/** The browser picker's list, as the person picker reads it, reduced to what the device receives. */
const browserPicker = async (client: Client) => ok(await client.get("/api/users")).users.map(({ id, name }: { id: string; name: string }) => ({ id, name }));

async function databaseIn(client: Client, workspaceId: string, title: string) {
  return ok(await client.post("/api/databases", { workspaceId, title })).database.id as string;
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  ids.admin = await admin.id();
  for (const [key, name] of [
    ["editor", "Ada Editor"],
    ["viewer", "Vic Viewer"],
    ["crew", "Gus Crew"],
    ["guest", "Gwen Guest"],
    ["outsider", "Olga Outsider"],
    ["colleague", "Otto Colleague"],
    ["disabled", "Dina Disabled"],
    ["recruit", "Rita Recruit"],
  ] as const) {
    people[key] = await account(name);
    ids[key] = await people[key].id();
  }
  team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const member = (workspaceId: string, userId: string, role: string) =>
    app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)").run(workspaceId, userId, role);
  member(team, ids.editor, "editor");
  member(team, ids.viewer, "viewer");
  member(team, ids.disabled, "editor");
  const crew = ok(await admin.post("/api/admin/groups", { name: "Crew" })).group.id as string;
  ok(await admin.put(`/api/admin/groups/${crew}/members`, { userId: ids.crew }));
  ok(await admin.put(`/api/workspaces/${team}/groups`, { groupId: crew, role: "editor" }));
  app.db.update(users).set({ disabled: true }).where(eq(users.id, ids.disabled)).run();

  database = await databaseIn(admin, team, "Tasks");
  person = ok(await admin.post(`/api/databases/${database}/properties`, { name: "Owner", type: "person" })).property.id;
  firstRow = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Shared row", values: { [person]: [ids.editor] } })).row.id;
  secondRow = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Private row", values: {} })).row.id;

  app.db.update(users).set({ role: "guest" }).where(eq(users.id, ids.guest)).run();
  ok(await admin.put(`/api/pages/${firstRow}/shares`, { userId: ids.guest, role: "editor" }));

  other = ok(await people.outsider.post("/api/workspaces", { name: "Elsewhere" })).workspace.id;
  member(other, ids.colleague, "editor");
  otherDatabase = await databaseIn(people.outsider, other, "Their tasks");
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

describe("the device directory is the browser picker's list", () => {
  it("for an administrator, a space editor and a member through a group", async () => {
    for (const [client, key] of [
      [admin, "admin"],
      [people.editor, "editor"],
      [people.crew, "crew"],
    ] as const) {
      const listed = directory(await read(await device(client), { databaseId: database }));
      expect(listed.users, key).toEqual(await browserPicker(client));
      expect(
        listed.users.map(({ id }) => id),
        key,
      ).toEqual(expect.arrayContaining([ids.admin, ids.editor, ids.viewer, ids.crew]));
      expect(
        listed.users.map(({ id }) => id),
        `${key}: a disabled account is never offered`,
      ).not.toContain(ids.disabled);
      // Names only: no address, avatar or role reaches the device.
      for (const entry of listed.users) expect(Object.keys(entry).sort()).toEqual(["id", "name"]);
    }
    const members = directory(await read(await device(people.editor), { databaseId: database })).users.map(({ id }) => id);
    expect(members, "the other space's people stay out").not.toContain(ids.outsider);
    expect(members).not.toContain(ids.colleague);
  });

  it("for a guest with one shared row: those the row is shared with and who shared it, never the space's members", async () => {
    const guest = await device(people.guest);
    const listed = directory(await read(guest, { databaseId: database, rowId: firstRow }));
    expect(listed.users).toEqual(await browserPicker(people.guest));
    expect(listed.users.map(({ id }) => id).sort()).toEqual([ids.admin, ids.guest].sort());
  });

  it("for a member of a second space: only the people of that space", async () => {
    const listed = directory(await read(await device(people.outsider), { databaseId: otherDatabase }));
    expect(listed.users).toEqual(await browserPicker(people.outsider));
    expect(listed.users.map(({ id }) => id).sort()).toEqual([ids.outsider, ids.colleague].sort());
  });
});

describe("who may read it", () => {
  it("refuses a viewer, a guest outside the shared row, a member of another space and pages that are not the database or its row", async () => {
    const notFound = async (headers: Record<string, string>, query: Record<string, string>, label: string) => {
      const response = await read(headers, query);
      expect(response.statusCode, label).toBe(404);
      expect(response.body, label).not.toMatch(/Ada Editor|Vic Viewer|Gus Crew/);
    };
    await notFound(await device(people.viewer), { databaseId: database }, "viewer");
    await notFound(await device(people.viewer), { databaseId: database, rowId: firstRow }, "viewer on a row");
    const guest = await device(people.guest);
    await notFound(guest, { databaseId: database }, "guest on the whole database");
    await notFound(guest, { databaseId: database, rowId: secondRow }, "guest on a row not shared with them");
    await notFound(await device(people.outsider), { databaseId: database }, "member of another space");
    await notFound(await device(people.outsider), { databaseId: database, rowId: firstRow }, "member of another space on a row");
    const editor = await device(people.editor);
    await notFound(editor, { databaseId: otherDatabase }, "editor on another space's database");
    await notFound(editor, { databaseId: firstRow }, "a row as a database");
    await notFound(editor, { databaseId: await admin.createPage(team, "Notes") }, "a document as a database");
    await notFound(editor, { databaseId: otherDatabase, rowId: firstRow }, "a row under another database");
    await notFound(editor, { databaseId: "missing" }, "a missing database");
    app.db.update(pages).set({ template: true }).where(eq(pages.id, secondRow)).run();
    await notFound(editor, { databaseId: database, rowId: secondRow }, "a row template");
    expect((await read(editor, { databaseId: database, extra: "1" })).statusCode).toBe(400);
    expect((await read(editor, {})).statusCode).toBe(400);
  });

  it("stops at once when the account loses access to the database", async () => {
    const editor = await device(people.editor);
    ok(await read(editor, { databaseId: database }));
    app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(team, ids.editor);
    expect((await read(editor, { databaseId: database })).statusCode).toBe(404);
    const guest = await device(people.guest);
    ok(await read(guest, { databaseId: database, rowId: firstRow }));
    ok(await admin.delete(`/api/pages/${firstRow}/shares/${ids.guest}`));
    expect((await read(guest, { databaseId: database, rowId: firstRow })).statusCode).toBe(404);
  });

  it("takes device sessions only: browser cookies, personal API tokens and revoked devices are refused", async () => {
    const cookie = await people.editor.request("GET", `${ROUTE}?databaseId=${database}`);
    expect(cookie.statusCode).toBe(401);
    const token = ok(await admin.post("/api/tokens", { name: "Script", workspaceIds: [team], readOnly: true, expiresInDays: null })).token as string;
    const api = await anon.request("GET", `${ROUTE}?databaseId=${database}`, undefined, { authorization: `Bearer ${token}` });
    expect(api.statusCode).toBe(401);
    expect(api.body).not.toMatch(/Ada Editor/);
    const session = await signInDevice(anon, people.editor);
    ok(await read(bearer(session.access_token), { databaseId: database }));
    app.db.update(deviceSessions).set({ revokedAt: Date.now() }).where(eq(deviceSessions.userId, ids.editor)).run();
    const revoked = await read(bearer(session.access_token), { databaseId: database });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.body).not.toMatch(/Ada Editor/);
  });
});

it("reflects a person joining, being renamed, disabled and removed, and answers 304 while nothing changed", async () => {
  const editor = await device(people.editor);
  const first = await read(editor, { databaseId: database });
  const before = directory(first);
  const tag = first.headers.etag as string;
  expect(tag).toBe(`"${before.revision}"`);
  expect(first.headers["cache-control"]).toBe("private, no-cache");
  expect(first.headers.vary?.toLowerCase()).toContain("authorization");
  expect(before.users.map(({ id }) => id)).not.toContain(ids.recruit);
  expect((await read(editor, { databaseId: database }, tag)).statusCode).toBe(304);

  app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')").run(team, ids.recruit);
  const joined = await read(editor, { databaseId: database }, tag);
  expect(directory(joined).users).toContainEqual({ id: ids.recruit, name: "Rita Recruit" });
  app.db.update(users).set({ name: "Rita Renamed" }).where(eq(users.id, ids.recruit)).run();
  const renamed = await read(editor, { databaseId: database }, joined.headers.etag as string);
  expect(directory(renamed).users).toContainEqual({ id: ids.recruit, name: "Rita Renamed" });
  app.db.update(users).set({ disabled: true }).where(eq(users.id, ids.recruit)).run();
  const disabled = await read(editor, { databaseId: database }, renamed.headers.etag as string);
  expect(directory(disabled).users.map(({ id }) => id)).not.toContain(ids.recruit);
  app.db.update(users).set({ disabled: false }).where(eq(users.id, ids.recruit)).run();
  const restored = directory(await read(editor, { databaseId: database }));
  expect(restored.users.map(({ id }) => id)).toContain(ids.recruit);
  app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(team, ids.recruit);
  const removed = directory(await read(editor, { databaseId: database }));
  expect(removed.users.map(({ id }) => id)).not.toContain(ids.recruit);
  expect(removed.users).toEqual(await browserPicker(people.editor));
});

describe("a person cell takes only people the picker offers", () => {
  const web = (suffix: string) => `/api/databases/${database}${suffix}`;

  it("in the browser: a disabled or unknown person is refused, a person already in the cell stays", async () => {
    const editor = people.editor;
    const set = (value: string[]) => editor.patch(web(`/rows/${firstRow}`), { values: { [person]: value } });
    for (const [userId, label] of [
      [ids.disabled, "disabled"],
      [ids.outsider, "outside the directory"],
    ] as const) {
      const refused = await set([ids.editor, userId]);
      expect(refused.statusCode, label).toBe(400);
      expect(refused.json(), label).toMatchObject({ error: "person_unavailable" });
    }
    ok(await set([ids.editor, ids.viewer]));
    // Vic is disabled afterwards: the cell keeps Vic when someone else is added.
    app.db.update(users).set({ disabled: true }).where(eq(users.id, ids.viewer)).run();
    ok(await set([ids.editor, ids.viewer, ids.crew]));
    const refusedRow = await editor.post(web("/rows"), { title: "New", values: { [person]: [ids.viewer] } });
    expect(refusedRow.statusCode).toBe(400);
    expect(refusedRow.json()).toMatchObject({ error: "person_unavailable" });
  });

  it("for a guest editing the whole database: a board card added to or moved into a member's column, and a row of a view filtered on a member, are taken", async () => {
    const guest = people.guest;
    ok(await admin.put(`/api/pages/${database}/shares`, { userId: ids.guest, role: "editor" }));
    // A guest's picker lists the database's grants and who shared it, never the space's members.
    const picker = ok(await guest.get("/api/users")).users.map(({ id }: { id: string }) => id);
    for (const member of [ids.editor, ids.crew, ids.viewer]) expect(picker).not.toContain(member);
    const properties = ok(await guest.get(web("/properties"))).properties as DatabaseProperty[];
    const owner = properties.find(({ id }) => id === person)!;
    const ctx = { properties, rows: [], me: ids.guest, weekStartsOn: 1 as const, timeZone: "UTC" };

    // The board, grouped by Owner: a new card in Ada's column, then the card dragged into Gus's column (group member).
    const card = newRowValues(ctx, {}, { prop: owner, key: ids.editor });
    const added = ok(await guest.post(web("/rows"), { title: "Card", values: card.values })).row.id as string;
    ok(await guest.patch(web(`/rows/${added}`), { values: { [person]: moveToGroup(owner, [ids.editor], ids.editor, ids.crew) } }));
    // Into a viewer's column, and from no one's column into Ada's.
    ok(await guest.patch(web(`/rows/${secondRow}`), { values: { [person]: moveToGroup(owner, null, "", ids.viewer) } }));
    // A view filtered "Owner contains Ada".
    const filtered = newRowValues(ctx, { filters: [{ propertyId: person, operator: "contains", value: ids.editor }] });
    ok(await guest.post(web("/rows"), { title: "Filtered", values: filtered.values }));
    expect(ok(await admin.get(web(`/rows/${added}`))).row.values[person]).toEqual([ids.crew]);

    // Refused alike: a member who left the space, a disabled account, someone of another space and an unknown id.
    app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(team, ids.viewer);
    const refusals = [];
    for (const [userId, label] of [
      [ids.viewer, "left the space"],
      [ids.disabled, "disabled"],
      [ids.colleague, "another space"],
      ["00000000-0000-7000-8000-000000000000", "unknown"],
    ] as const) {
      const refused = await guest.patch(web(`/rows/${added}`), { values: { [person]: moveToGroup(owner, [ids.crew], ids.crew, userId) } });
      expect(refused.statusCode, label).toBe(400);
      refusals.push(refused.body);
      const created = await guest.post(web("/rows"), { title: "Card", values: newRowValues(ctx, {}, { prop: owner, key: userId }).values });
      expect(created.statusCode, label).toBe(400);
      refusals.push(created.body);
    }
    // The same answer whether the account is missing or exists without access.
    expect([...new Set(refusals)]).toEqual([refusals[0]]);
    expect(JSON.parse(refusals[0]!)).toMatchObject({ error: "person_unavailable" });
  });

  it("from a device: a queued edit naming someone disabled or removed meanwhile is refused with the cell named", async () => {
    const editor = await device(people.editor);
    const incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, editor)).watermark.incarnation as string;
    const revise = async (id: string) =>
      mobileCommandRevisionSchema.parse(ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${id}`, undefined, editor)));
    const uuid = () => {
      const clock = Date.now().toString(16).padStart(12, "0");
      const entropy = randomBytes(9).toString("hex");
      return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
    };
    const cell = `p:${person}`;
    const setCells = (state: MobileCommandTarget, value: string[]) => ({
      id: uuid(),
      type: "row.setCells",
      payload: { id: firstRow, databaseId: database, values: { [person]: value } },
      base: { [cell]: state.fields[cell]!.revision },
      dependsOn: [],
    });
    const send = async (command: unknown) =>
      mobileCommandResultsSchema.parse(ok(await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, editor))).outcomes[0];

    // Queued while Rita was a member; she is disabled before it arrives.
    app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')").run(team, ids.recruit);
    const queued = setCells(await revise(firstRow), [ids.editor, ids.recruit]);
    app.db.update(users).set({ disabled: true }).where(eq(users.id, ids.recruit)).run();
    expect(await send(queued)).toMatchObject({ outcome: "refused", reason: "validation", cell: { rowId: firstRow, propertyId: person } });

    // Queued while Vic was in the space; Vic is removed from it before it arrives.
    const removedQueued = setCells(await revise(firstRow), [ids.editor, ids.viewer]);
    app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(team, ids.viewer);
    const refused = await send(removedQueued);
    expect(refused).toMatchObject({ outcome: "refused", reason: "validation", cell: { rowId: firstRow, propertyId: person } });
    expect(JSON.stringify(refused)).not.toMatch(/Vic Viewer/);

    // Someone the picker still offers goes through, and the cell keeps the person it named.
    expect(await send(setCells(await revise(firstRow), [ids.editor, ids.crew]))).toMatchObject({ outcome: "applied" });
    // A row created offline with a person removed meanwhile is refused too.
    const offlineRow = uuid();
    const created = await send({
      id: uuid(),
      type: "row.create",
      payload: { id: offlineRow, databaseId: database, title: "Offline", values: { [person]: [ids.viewer] } },
      base: {},
      dependsOn: [],
    });
    expect(created).toMatchObject({ outcome: "refused", reason: "validation", cell: { rowId: offlineRow, propertyId: person } });
  });
});
