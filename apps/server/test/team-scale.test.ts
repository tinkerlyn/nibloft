import { mobileCatalogSnapshotSchema, type FileImportJob, type MobileCatalogEntry, type PageSummary, type WorkspaceSummary } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { fileStore } from "../src/files.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const machineBase = "/api/machine/v1";
const mobileBase = "/api/mobile/v1";
const catalogPath = mobileBase + "/catalog/snapshot?limit=7";
const importPath = "/api/import/files";
const groupName = "Editors";
const image = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

type TeamContext = { id: string; name: string; role: "member"; workspaceIds: string[] };
type TeamDirectory = { groups: { id: string; name: string }[]; members: { id: string; name: string }[] };
type Policy = { limits: { storageBytes: number }; features: { publicLinks?: boolean }; storage: { usedBytes: number; reservedBytes: number } };
type SpaceFixture = { id: string; pageId: string };
type TeamFixture = { context: TeamContext; joined: boolean; memberPath: string; primary: SpaceFixture; workspaces: SpaceFixture[] };

let app: FastifyInstance | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (app) {
    try {
      await app.close();
    } finally {
      app.db.$client.close();
      app = undefined;
    }
  }
});

function json<T>(response: LightMyRequestResponse, status = 200): T {
  expect(response.statusCode, response.body).toBe(status);
  return response.json<T>();
}

function multipart(fields: Record<string, string>, field: string, filename: string, data: Buffer) {
  const boundary = "nibloft-team-scale";
  const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  return {
    body: Buffer.concat([Buffer.from(parts.join("")), data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

function upload(browser: Client, pageId: string) {
  const { body, headers } = multipart({}, "file", "sample.png", image);
  return browser.post(`/api/pages/${pageId}/attachments`, body, headers);
}

function startImport(browser: Client, workspaceId: string, title: string) {
  const doc = Buffer.from(`<html><body><h1>${title}</h1><p><img src="data:image/png;base64,${image.toString("base64")}"></p></body></html>`);
  const { body, headers } = multipart({ workspaceId }, "files", title + ".html", doc);
  return browser.post(importPath, body, headers);
}

const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const storage = (usedBytes: number, reservedBytes = 0) => ({ usedBytes, reservedBytes });
const catalogUrl = (cursor: string | null = null) => catalogPath + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");

it("keeps personal and team views and usage consistent across imports and a membership removal on one instance", async () => {
  const server = (app = await makeApp());
  const owner = await setupAdmin(server);
  const member = await inviteUser(server, owner, {
    name: "Multi-team member",
    email: "multi-team@example.test",
    password: "synthetic-member-password",
    locale: "en",
  });
  const ownerId = await owner.id();
  const memberId = await member.id();
  const personal = await member.personalWorkspace();
  const access = new Client(server);
  const key = json<{ secret: string }>(
    await owner.post("/api/admin/machine-keys", {
      name: "Team integration fixture",
      scope: { kind: "instance" },
      actions: ["teams:write", "members:write", "policy:write", "usage:read"],
    }),
  );
  const machine = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    access.request(method, machineBase + path, body, { ...bearer(key.secret), ...headers });
  const deviceHeaders = bearer((await signInDevice(access, member)).access_token);
  const device = (path: string) => access.request("GET", path, undefined, deviceHeaders);

  const createSpace = async (teamId: string, name: string) => {
    const { workspace } = json<{ workspace: WorkspaceSummary }>(await owner.post(`/api/teams/${teamId}/workspaces`, { name }));
    return { id: workspace.id, pageId: await owner.createPage(workspace.id, name + " note") };
  };
  const fixtures: TeamFixture[] = [];
  for (let index = 0; index < 50; index++) {
    const name = `Team ${String(index + 1).padStart(2, "0")}`;
    const { team } = json<{ team: { id: string } }>(await machine("POST", "/teams", { name, ownerId }), 201);
    const primary = await createSpace(team.id, name + " workspace");
    const memberPath = `/teams/${team.id}/members/${memberId}`;
    const workspaces = [primary];
    const joined = index < 24;
    const context: TeamContext = { id: team.id, name, role: "member", workspaceIds: [] };
    if (joined) json(await machine("PUT", memberPath, { role: "member" }), 201);
    if (index < 2) {
      workspaces.push(await createSpace(team.id, name + " second workspace"));
      const groupsPath = `/api/teams/${team.id}/groups`;
      const { group } = json<{ group: { id: string } }>(await owner.post(groupsPath, { name: groupName }), 201);
      expect((await owner.request("PUT", `${groupsPath}/${group.id}/members/${memberId}`)).statusCode).toBe(204);
      for (const workspace of workspaces) {
        json(await owner.put(`/api/workspaces/${workspace.id}/groups`, { groupId: group.id, role: "editor" }));
      }
      const browserDirectory = json<TeamDirectory>(await member.get(`/api/teams/${team.id}/directory`));
      expect(browserDirectory.groups).toEqual([{ id: group.id, name: groupName }]);
      expect(byId(browserDirectory.members).map(({ id }) => id)).toEqual([memberId, ownerId].sort((a, b) => a.localeCompare(b)));
      expect(json(await device(`${mobileBase}/teams/${team.id}/directory`))).toEqual(browserDirectory);
    } else if (index < 23) {
      json(await owner.put(`/api/workspaces/${primary.id}/members`, { userId: memberId, role: "viewer" }));
    }
    if (index < 23) context.workspaceIds = workspaces.map(({ id }) => id);
    fixtures.push({ context, joined, memberPath, primary, workspaces });
  }
  const [leaving, staying] = fixtures;
  const contexts = fixtures.filter(({ joined }) => joined).map(({ context }) => context);
  const remaining = contexts.filter(({ id }) => id !== leaving.context.id);
  const accountScope = `/accounts/${memberId}`;
  const teamScope = ({ id }: TeamContext) => `/teams/${id}`;
  const leavingScope = teamScope(leaving.context);
  const stayingScope = teamScope(staying.context);
  const setPolicy = async (scope: string, storageBytes: number, publicLinks?: boolean) =>
    json(
      await machine(
        "PATCH",
        scope + "/policy",
        { limits: { storageBytes }, features: publicLinks === undefined ? {} : { publicLinks } },
        { "if-match": '"0"' },
      ),
    );
  await setPolicy(accountScope, image.length * 2);
  await setPolicy(leavingScope, image.length * 3, false);
  await setPolicy(stayingScope, image.length, true);
  json(await upload(member, leaving.primary.pageId));
  const personalPage = await member.createPage(personal, "Personal note");

  const readCatalog = async (cursor: string | null = null) => mobileCatalogSnapshotSchema.parse(json(await device(catalogUrl(cursor))));
  async function checkViews(expected: TeamContext[]) {
    const browserDiscovery = await member.get("/api/auth/me/teams");
    const deviceDiscovery = await device(mobileBase + "/account/teams");
    expect(browserDiscovery.headers["cache-control"]).toBe("private, no-store");
    expect(deviceDiscovery.headers["cache-control"]).toBe("private, no-store");
    const browser = json<{ teams: TeamContext[] }>(browserDiscovery);
    expect(json(deviceDiscovery)).toEqual(browser);
    const sortSpaces = (teams: TeamContext[]) => byId(teams).map((team) => ({ ...team, workspaceIds: [...team.workspaceIds].sort() }));
    expect(sortSpaces(browser.teams)).toEqual(sortSpaces(expected));

    const first = await readCatalog();
    const entries: MobileCatalogEntry[] = [...first.entries];
    const cursors = new Set<string>();
    let cursor = first.nextCursor;
    while (cursor && cursors.size < 16) {
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
      const next = await readCatalog(cursor);
      expect(next.watermark).toEqual(first.watermark);
      entries.push(...next.entries);
      cursor = next.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(cursors.size).toBeGreaterThan(1);
    const spaces = json<{ workspaces: WorkspaceSummary[] }>(await member.get("/api/workspaces")).workspaces;
    const catalogSpaces = entries
      .filter((entry) => entry.type === "space")
      .sort((a, b) => a.order - b.order)
      .map(({ id, name, role, kind, icon }) => ({ id, name, role, kind, icon }));
    expect(catalogSpaces).toEqual(spaces);
    expect(spaces.map(({ id }) => id).sort()).toEqual([personal, ...expected.flatMap(({ workspaceIds }) => workspaceIds)].sort());

    const pageSummary = ({ id, workspaceId, title }: Pick<PageSummary, "id" | "workspaceId" | "title">) => ({ id, workspaceId, title });
    const browserPages = json<{ pages: PageSummary[] }>(await member.get("/api/pages/all")).pages;
    const devicePages = entries.filter((entry) => entry.type === "page").filter((entry) => entry.tree?.section === "space");
    expect(byId(devicePages.map(pageSummary))).toEqual(byId(browserPages.map(pageSummary)));
    const expectedFixturePages = fixtures
      .flatMap(({ workspaces }) => workspaces)
      .filter(({ id }) => spaces.some((space) => space.id === id))
      .map(({ pageId }) => pageId);
    const knownFixturePages = new Set(fixtures.flatMap(({ workspaces }) => workspaces.map(({ pageId }) => pageId)));
    expect(
      devicePages
        .map(({ id }) => id)
        .filter((id) => knownFixturePages.has(id))
        .sort(),
    ).toEqual(expectedFixturePages.sort());
    expect(devicePages).toContainEqual(expect.objectContaining({ id: personalPage, workspaceId: personal }));
    return { cursor: first.nextCursor, pages: devicePages };
  }

  async function checkPolicy(workspaceId: string, expected: Policy) {
    const browser = json<Policy>(await member.get(`/api/auth/workspaces/${workspaceId}/policy`));
    expect(browser).not.toHaveProperty("ownedByCurrentAccount");
    // Only the device response confirms direct ownership, and only for the member's own workspace, never a team's.
    const attestation = workspaceId === personal ? { ownedByCurrentAccount: true } : {};
    expect(json(await device(`${mobileBase}/workspaces/${workspaceId}/policy`))).toEqual({ ...browser, ...attestation });
    expect(browser).toMatchObject(expected);
    expect(browser.features.publicLinks).toBe(expected.features.publicLinks);
  }
  const readUsage = async (scope: string) => json(await machine("GET", scope + "/usage"));
  const baseline = await checkViews(contexts);
  for (const { id } of leaving.workspaces) {
    await checkPolicy(id, { limits: { storageBytes: image.length * 3 }, features: { publicLinks: false }, storage: storage(image.length) });
  }
  await checkPolicy(personal, { limits: { storageBytes: image.length * 2 }, features: {}, storage: storage(0) });
  await checkPolicy(staying.primary.id, { limits: { storageBytes: image.length }, features: { publicLinks: true }, storage: storage(0) });

  const store = fileStore(server.config.dataDir);
  const putBuffer = store.putBuffer.bind(store);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const writes = vi.spyOn(store, "putBuffer").mockImplementation(async (...args) => {
    await gate;
    return putBuffer(...args);
  });
  const imports = [
    { workspaceId: personal, title: "Personal import" },
    { workspaceId: staying.primary.id, title: "Team import" },
  ];
  const jobStatus = async (workspaceId: string) => json<{ job: FileImportJob | null }>(await member.get(`${importPath}?workspaceId=${workspaceId}`)).job;
  let completed: (FileImportJob | null)[] = [];
  try {
    const responses = await Promise.all(imports.map(({ workspaceId, title }) => startImport(member, workspaceId, title)));
    for (const [index, response] of responses.entries()) {
      expect(json<{ job: FileImportJob }>(response).job).toMatchObject({ workspaceId: imports[index].workspaceId, status: "running" });
    }
    await expect.poll(() => writes.mock.calls.length).toBe(2);
    expect(await readUsage(accountScope)).toMatchObject({ storage: storage(0, image.length), teams: { total: 24 } });
    expect(await readUsage(stayingScope)).toMatchObject({ storage: storage(0, image.length), members: { total: 2 } });
    expect(await readUsage(leavingScope)).toMatchObject({ storage: storage(image.length), members: { total: 2 } });
    expect(await readUsage("/instance")).toMatchObject({ storage: storage(image.length, image.length * 2), teams: { total: 50 } });

    expect((await machine("DELETE", leaving.memberPath)).statusCode).toBe(204);
    const stale = json(await device(catalogUrl(baseline.cursor)), 409);
    expect(stale).toMatchObject({ error: "catalog_reset", reason: "grants_changed" });
    expect(json(await member.get(`/api/pages/${leaving.primary.pageId}`), 404)).toMatchObject({ error: "not_found" });
    expect(json(await device(`${mobileBase}/workspaces/${leaving.primary.id}/policy`), 404)).toMatchObject({ error: "not_found" });
    expect(json(await member.get(`/api/auth/workspaces/${leaving.primary.id}/policy`), 404)).toMatchObject({ error: "not_found" });
    for (const { workspaceId } of imports) expect(await jobStatus(workspaceId)).toMatchObject({ status: "running" });
  } finally {
    release();
    // Let accepted background jobs finish before server and SQLite teardown, including on assertion failures.
    await expect
      .poll(
        async () => {
          completed = await Promise.all(imports.map(({ workspaceId }) => jobStatus(workspaceId)));
          return completed.some((job) => job?.status === "running");
        },
        { timeout: 5000 },
      )
      .toBe(false);
  }
  for (const [index, job] of completed.entries()) {
    expect(job).toMatchObject({ workspaceId: imports[index].workspaceId, status: "done", error: null, report: { pages: 1, files: 1 } });
  }
  const refreshed = await checkViews(remaining);
  for (const { workspaceId, title } of imports) {
    expect(refreshed.pages).toContainEqual(expect.objectContaining({ workspaceId, title }));
  }
  await checkPolicy(personal, { limits: { storageBytes: image.length * 2 }, features: {}, storage: storage(image.length) });
  for (const { id } of staying.workspaces) {
    await checkPolicy(id, { limits: { storageBytes: image.length }, features: { publicLinks: true }, storage: storage(image.length) });
  }
  expect(json(await upload(member, staying.workspaces[1].pageId), 413)).toMatchObject({ error: "storage_limit" });
  expect(await readUsage(accountScope)).toMatchObject({ storage: storage(image.length), teams: { total: 23 } });
  expect(await readUsage(stayingScope)).toMatchObject({ storage: storage(image.length), members: { total: 2 } });
  expect(await readUsage(leavingScope)).toMatchObject({ storage: storage(image.length), members: { total: 1 } });
  expect(await readUsage("/instance")).toMatchObject({ storage: storage(image.length * 3), teams: { total: 50 } });
}, 15_000);
