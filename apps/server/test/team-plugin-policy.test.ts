import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { teams, workspaceOwnership } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const server = `
export function activate(api) {
  api.route("POST", "/request", ({ user, body }) => api.request(user.id, body.method, body.path, body.payload));
  api.route("POST", "/attach/:id", ({ user, params }) => api.attachments.create({
    userId: user.id, pageId: params.id, filename: "fixture.txt", mimeType: "text/plain", data: Buffer.from("fixture")
  }));
  api.route("POST", "/cells/:id", ({ user, params }) => ({ values: api.cells.fromText(user.id, params.id, {}) }));
  api.formulaFunction("scopeProbe", { min: 0, max: 0, help: "", run: () => 42 });
}
`;

const root = "/api/plugins/scope_probe";
const team = (id: string) => ({ kind: "team", id }) as const;
const teamPolicy = (id: string) => `/api/machine/v1/teams/${id}/policy`;
let app: FastifyInstance;
let admin: Client;

beforeEach(async () => {
  app = await makeApp((dataDir) => {
    const dir = path.join(dataDir, "plugins", "scope_probe");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "server.mjs"), server);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "scope_probe", name: "Scope probe", version: "1.0.0", server: "server.mjs" }));
  });
  admin = await setupAdmin(app);
  expect((await admin.patch("/api/admin/plugins/scope_probe", { enabled: true })).statusCode).toBe(200);
  app.db
    .insert(teams)
    .values([
      { id: "team_a", name: "Team A" },
      { id: "team_b", name: "Team B" },
    ])
    .run();
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});

async function workspace(teamId: string) {
  const res = await admin.post("/api/workspaces", { name: teamId });
  expect(res.statusCode, res.body).toBe(200);
  const id = res.json().workspace.id as string;
  app.db.insert(workspaceOwnership).values({ workspaceId: id, teamId }).run();
  return id;
}

async function database(workspaceId: string) {
  const res = await admin.post("/api/databases", { workspaceId, title: "Plugin data" });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().database.id as string;
}

function throughPlugin(method: string, url: string, payload?: object) {
  return admin.post(`${root}/request`, { method, path: url, payload });
}

it("stores the machine policy with exact team authority, revision, replay and audit", async () => {
  const id = await workspace("team_a");
  const issue = async (scope: { kind: "team"; id: string } | { kind: "instance" }) => {
    const res = await admin.post("/api/admin/machine-keys", {
      name: "Fixture",
      scope,
      actions: ["policy:read", "policy:write", "audit:read"],
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().secret as string;
  };
  const secret = await issue(team("team_a"));
  const call = (method: "GET" | "PATCH", url: string, revision = 0, payload?: object, key?: string, credential = secret) =>
    app.inject({
      method,
      url,
      payload,
      headers: { authorization: `Bearer ${credential}`, "if-match": `"${revision}"`, ...(key ? { "idempotency-key": key } : {}) },
    });
  const policy = teamPolicy("team_a");
  const unset = { revision: 0, limits: {}, features: {} };
  expect((await call("GET", policy)).json()).toEqual(unset);
  const browser = `/api/auth/workspaces/${id}/policy`;
  expect((await admin.get(browser)).json()).not.toHaveProperty("pluginAllowlist");
  const anonymous = new Client(app);
  const device = await signInDevice(anonymous, admin);
  const devicePolicy = (url: string) => anonymous.request("GET", `/api/mobile/v1/${url}/policy`, undefined, bearer(device.access_token));
  expect((await call("PATCH", teamPolicy("team_b"), 0, { pluginAllowlist: [] })).statusCode).toBe(404);
  const instance = await issue({ kind: "instance" });
  expect((await call("PATCH", "/api/machine/v1/instance/policy", 0, { pluginAllowlist: [] }, undefined, instance)).statusCode).toBe(400);
  for (const invalid of [["nonexistent"], ["timer", "timer"], ["TIMER"], "timer"]) {
    expect((await call("PATCH", policy, 0, { pluginAllowlist: invalid })).statusCode).toBe(400);
  }
  const patch = { pluginAllowlist: ["timer", "rating"], limits: { historyDays: 30 }, features: { guests: false } };
  const saved = await call("PATCH", policy, 0, patch, "set-allowlist");
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.headers.etag).toBe('"1"');
  expect(saved.json()).toEqual({ revision: 1, ...patch, pluginAllowlist: ["rating", "timer"] });
  expect((await call("GET", `${policy}/effective`)).json()).toEqual(saved.json());
  expect((await admin.get(browser)).json()).toMatchObject({ pluginAllowlist: ["rating", "timer"], revision: 1 });
  const native = await devicePolicy(`workspaces/${id}`);
  expect(native.statusCode, native.body).toBe(200);
  expect(native.json()).toMatchObject({ pluginAllowlist: ["rating", "timer"], revision: 1 });
  expect((await devicePolicy("account")).json()).not.toHaveProperty("pluginAllowlist");
  expect((await call("PATCH", policy, 0, { pluginAllowlist: [] })).statusCode).toBe(412);
  expect((await call("PATCH", policy, 1, { features: { api: false } })).json()).toMatchObject({ pluginAllowlist: ["rating", "timer"] });
  expect((await call("PATCH", policy, 2, patch, "set-allowlist")).body).toBe(saved.body);
  expect((await call("PATCH", policy, 2, { pluginAllowlist: [] })).json()).toMatchObject({ pluginAllowlist: [] });
  expect((await admin.get(browser)).json()).toMatchObject({ pluginAllowlist: [] });
  expect((await call("PATCH", policy, 3, { pluginAllowlist: null })).json()).toEqual({
    revision: 4,
    limits: { historyDays: 30 },
    features: { guests: false, api: false },
  });
  expect((await admin.get(browser)).json()).not.toHaveProperty("pluginAllowlist");
  expect((await devicePolicy(`workspaces/${id}`)).json()).not.toHaveProperty("pluginAllowlist");
  const audit = (await call("GET", "/api/machine/v1/teams/team_a/audit")).json();
  expect(audit.entries).toEqual(
    expect.arrayContaining([expect.objectContaining({ event: "policy.updated", details: expect.objectContaining({ pluginAllowlistChanged: true }) })]),
  );
});

it("enforces the resource owner's allowlist for a bundled plugin, scoped SDK calls and SDK writes", async () => {
  const first = await workspace("team_a");
  const second = await workspace("team_b");
  const personal = await admin.personalWorkspace();
  const [a, b, own] = await Promise.all([database(first), database(second), database(personal)]);
  const attachmentPage = await admin.createPage(first, "Attachment destination");
  const columns = (id: string) => `/api/plugins/timer/databases/${id}/columns`;
  const builtinWrite = (id: string) => admin.post(columns(id), { durationUnit: "minutes" });
  const allow = (revision: number, pluginAllowlist: string[] | null) =>
    patchPolicy(app.db, team("team_a"), revision, { pluginAllowlist }, (id) => app.plugins.isInstalled(id));
  expect((await admin.get(columns(a))).statusCode).toBe(200);
  expect((await throughPlugin("GET", `/databases/${a}`)).statusCode).toBe(200);
  expect((await throughPlugin("GET", "/auth/me")).statusCode).toBe(200);
  allow(0, ["timer"]);
  expect((await builtinWrite(a)).statusCode).toBe(200);

  const dbList = await throughPlugin("GET", "/databases");
  expect(dbList.statusCode, dbList.body).toBe(200);
  expect(
    dbList
      .json()
      .databases.map(({ id }: { id: string }) => id)
      .sort(),
  ).toEqual([b, own].sort());
  for (const [method, url, payload] of [
    ["GET", `/databases/${a}`],
    ["POST", `/databases/${a}/rows`, { title: "Denied row" }],
    ["POST", "/databases", { workspaceId: first, title: "Denied database" }],
    ["PATCH", `/pages/${attachmentPage}`, { title: "Denied title" }],
  ] as const) {
    expect((await throughPlugin(method, url, payload)).statusCode).toBe(404);
  }
  expect((await throughPlugin("GET", `/pages/${attachmentPage}/history`)).json().error).toBe("plugins_off");
  expect((await admin.post(`${root}/attach/${attachmentPage}`)).json().error).toBe("plugins_off");
  expect((await admin.post(`${root}/cells/${a}`)).json().error).toBe("plugins_off");
  expect((await admin.get(`/api/pages/${attachmentPage}`)).json().page.title).toBe("Attachment destination");
  expect((await admin.get(`/api/databases/${a}`)).json().database.rows).toEqual([]);
  expect((await throughPlugin("POST", `/databases/${own}/rows`, { title: "Personal row" })).statusCode).toBe(200);
  expect((await throughPlugin("GET", `/databases/${b}`)).statusCode).toBe(200);

  allow(1, []);
  expect((await builtinWrite(a)).statusCode).toBe(404);
  expect((await builtinWrite(b)).statusCode).toBe(200);
  expect((await admin.get("/api/plugins/timer/state")).statusCode).toBe(200);
  allow(2, ["timer", "scope_probe"]);
  expect((await admin.post(`${root}/attach/${attachmentPage}`)).statusCode).toBe(200);
  expect((await admin.post(`${root}/cells/${a}`)).statusCode).toBe(200);
  patchPolicy(app.db, team("team_a"), 3, { features: { plugins: false } });
  expect((await builtinWrite(a)).statusCode).toBe(404);
  expect((await builtinWrite(b)).statusCode).toBe(200);
  expect((await admin.patch("/api/admin/plugins/timer", { enabled: false })).statusCode).toBe(200);
  expect((await builtinWrite(b)).statusCode).toBe(404);
  expect((await admin.patch("/api/admin/plugins/timer", { enabled: true })).statusCode).toBe(200);
  patchPolicy(app.db, { kind: "instance" }, 0, { features: { plugins: false } });
  expect((await builtinWrite(a)).json().error).toBe("plugins_off");
  expect((await throughPlugin("GET", `/databases/${own}`)).json().error).toBe("plugins_off");
});

it("rechecks secondary write targets and evaluates plugin formulas in the owning workspace", async () => {
  const first = await workspace("team_a");
  const a = await database(first);
  const b = await database(await workspace("team_b"));
  const relation = await admin.post(`/api/databases/${b}/properties`, {
    name: "Link",
    type: "relation",
    config: { databaseId: a },
    twoWay: true,
  });
  expect(relation.statusCode, relation.body).toBe(200);
  const link = relation.json().property.id as string;
  const target = await admin.post(`/api/databases/${a}/rows`, { title: "Team A row" });
  const targetId = target.json().row.id as string;
  const source = await admin.post(`/api/databases/${b}/rows`, { title: "Team B row", values: { [link]: [targetId] } });
  expect(source.statusCode, source.body).toBe(200);
  const row = `/databases/${b}/rows/${source.json().row.id}`;

  const formula = await admin.post(`/api/databases/${a}/properties`, { name: "Probe", type: "formula", config: { expression: "scopeProbe()" } });
  expect(formula.statusCode, formula.body).toBe(200);
  const formulaId = formula.json().property.id as string;
  const button = await admin.createPage(first, "Formula button");
  const buttonContent = {
    type: "doc",
    content: [
      {
        type: "buttonBlock",
        attrs: { id: "fixture-button", config: { label: "Open", steps: [{ type: "open", url: "/page/result-{{= scopeProbe() }}" }] } },
      },
    ],
  };
  expect((await admin.put(`/api/pages/${button}/content`, { content: buttonContent })).statusCode).toBe(200);
  const runButton = () => admin.post("/api/buttons/run", { source: { kind: "block", pageId: button, blockId: "fixture-button" }, now: "2026-01-01T10:00" });
  expect((await runButton()).json()).toMatchObject({ open: "/page/result-42" });
  const original = await admin.get(`/api/databases/${a}`);
  expect(original.json().database.rows[0].values[formulaId]).toEqual({ kind: "number", value: 42 });
  patchPolicy(app.db, team("team_a"), 0, { pluginAllowlist: [] }, (id) => app.plugins.isInstalled(id));

  // Clearing an existing two-way cell also writes in the other database.
  expect((await throughPlugin("PATCH", row, { values: { [link]: null } })).statusCode).toBe(404);
  expect((await throughPlugin("DELETE", `/databases/${b}/properties/${link}`)).statusCode).toBe(404);
  expect((await admin.get(`/api${row}`)).json().row.values[link]).toEqual([targetId]);
  expect((await throughPlugin("GET", row)).json().row.values[link]).toBeNull();
  expect((await runButton()).json().error).toBe("bad_formula");
  const refreshed = await admin.request("GET", `/api/databases/${a}`, undefined, { "if-none-match": original.headers.etag as string });
  expect(refreshed.statusCode, refreshed.body).toBe(200);
  expect(refreshed.json().database.rows[0].values[formulaId]).toMatchObject({ kind: "error" });
});
