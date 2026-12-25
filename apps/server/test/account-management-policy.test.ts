import { rmSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { teams, users, workspaceMembers, workspaces } from "../src/db/schema.js";
import { Client, makeApp } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const policyPath = "/api/auth/me/policy";
const destination = "https://accounts.example.test/manage";
let app: FastifyInstance | undefined;

async function setup(env: Record<string, string> = {}) {
  const instance = (app = await makeApp(undefined, env));
  instance.db.insert(users).values([
    { id: "alice", name: "Alice", email: "alice@example.test", passwordHash: "unused" },
    { id: "guest", name: "Guest", email: "guest@example.test", passwordHash: "unused", role: "guest" },
  ]).run();
  instance.db.insert(workspaces).values({ id: "own", name: "Own", kind: "shared", createdBy: "alice" }).run();
  instance.db.insert(workspaceMembers).values({ workspaceId: "own", userId: "alice", role: "owner" }).run();
  const signedIn = (id: string) => {
    const client = new Client(instance);
    client.cookie = `${SESSION_COOKIE}=${createSession(instance.db, id).token}`;
    return client;
  };
  return { member: signedIn("alice"), guest: signedIn("guest"), anon: new Client(instance) };
}

afterEach(async () => {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
  app = undefined;
});

it("keeps the default account policy response unchanged", async () => {
  const { member } = await setup();
  const reply = await member.get(policyPath);
  expect(reply.statusCode).toBe(200);
  expect(reply.json()).not.toHaveProperty("accountManagementUrl");
});

it("tells members in no team whether the server has any, and nothing else about them", async () => {
  const { member } = await setup();
  const before = await member.get(policyPath);
  expect(before.json()).not.toHaveProperty("teams");
  app!.db.insert(teams).values({ id: "team", name: "Choir", createdBy: "guest" }).run();
  expect((await member.get(policyPath)).json()).toEqual({ ...before.json(), teams: true });
  expect((await member.get("/api/auth/workspaces/own/policy")).json()).not.toHaveProperty("teams");
});

it.each([
  "",
  "http://accounts.example.test/manage",
  "//accounts.example.test/manage",
  "https:///accounts.example.test/manage",
  "https://alice:secret@accounts.example.test/manage",
  "https://@accounts.example.test/manage",
  "https://accounts.example.test/manage?",
  "https://accounts.example.test/manage#",
  "https://accounts.example.test/manage?next=https://elsewhere.example.test",
  "https://accounts.example.test/\nmanage",
  "https://accounts.example.test\\manage",
  "https://notes.example.test.:8443/manage",
])("ignores an invalid configured destination (%j)", (value) => {
  expect(loadConfig({ APP_URL: "https://notes.example.test", ACCOUNT_MANAGEMENT_URL: value }).accountManagementUrl).toBeUndefined();
});

it("only advertises the fixed URL to a signed-in browser member on the account policy read", async () => {
  const { member, guest, anon } = await setup({ ACCOUNT_MANAGEMENT_URL: destination });
  const account = await member.get(`${policyPath}?next=https://elsewhere.example.test`);
  expect(account.statusCode).toBe(200);
  expect(account.headers["cache-control"]).toBe("private, no-store");
  expect(account.json().accountManagementUrl).toBe(destination);
  const workspace = await member.get("/api/auth/workspaces/own/policy");
  expect(workspace.statusCode).toBe(200);
  expect(workspace.json()).not.toHaveProperty("accountManagementUrl");
  for (const [client, status] of [[anon, 401], [guest, 404]] as const) {
    const refused = await client.get(policyPath);
    expect(refused.statusCode).toBe(status);
    expect(refused.json()).not.toHaveProperty("accountManagementUrl");
  }
  const { access_token } = await signInDevice(anon, member);
  const device = await anon.request("GET", "/api/mobile/v1/account/policy", undefined, bearer(access_token));
  expect(device.statusCode).toBe(200);
  expect(device.json()).not.toHaveProperty("accountManagementUrl");
});
