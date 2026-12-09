import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deviceSessions, deviceTokenTombstones } from "../src/mobile/sessions/schema.js";
import { purgeDeviceSessions } from "../src/mobile/sessions/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, ORIGIN, PATH, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;
const MEMBER = { name: "Member", email: "member@example.com", password: "member-password" };
const rid = (c: string) => c.repeat(42) + "A";

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const current = async (access: string) => (await anon.request("GET", PATH + "/current", undefined, bearer(access))).json();
const refresh = async (token: string, requestId = rid("B")) =>
  (
    await anon.post("/api/oauth/token", { grant_type: "refresh_token", client_id: MOBILE_CLIENT_ID, refresh_token: token, refresh_request_id: requestId })
  ).json();
const sessionId = async (pair: TokenPair) => (await current(pair.access_token)).session.id as string;

it("ended sessions answer with their terminal error for every retained credential and are never revived", async () => {
  const first = await signInDevice(anon, admin);
  const second = await refresh(first.refresh_token, rid("C"));
  expect(second.access_token).toBeDefined();
  const id = await sessionId(second);
  expect((await admin.request("DELETE", `${PATH}/${id}`, undefined, { origin: ORIGIN })).statusCode).toBe(204);
  expect(app.db.select().from(deviceSessions).where(eq(deviceSessions.id, id)).get()).toBeUndefined();
  expect((await current(second.access_token)).error).toBe("session_revoked");
  expect((await refresh(second.refresh_token)).error_reason).toBe("session_revoked");
  // The rotated token inside its 30-second recovery window, with the original request id, is not recovered.
  expect((await refresh(first.refresh_token, rid("C"))).error_reason).toBe("session_revoked");
  expect((await refresh(first.refresh_token)).error_reason).toBe("session_revoked");
  // The previous access token was never tombstoned (it was replaced at rotation), so it is just unknown.
  expect((await current(first.access_token)).error).toBe("bad_token");
  // Idempotent repeat delete, then maintenance: no primary-key collision.
  expect((await admin.request("DELETE", `${PATH}/${id}`, undefined, { origin: ORIGIN })).statusCode).toBe(204);
  purgeDeviceSessions(app.db);
  expect(app.db.select().from(deviceTokenTombstones).all()).toHaveLength(3);
});

it("reuse detection still ends the family before the row is deleted", async () => {
  const first = await signInDevice(anon, admin);
  const second = await refresh(first.refresh_token, rid("C"));
  expect((await refresh(first.refresh_token, rid("D"))).error_reason).toBe("refresh_reused");
  expect((await refresh(second.refresh_token)).error_reason).toBe("session_revoked");
  expect((await current(second.access_token)).error).toBe("session_revoked");
  expect((await refresh(first.refresh_token, rid("D"))).error_reason).toBe("session_revoked");
});

it("revoke-all and account disable end active and already-expired sessions without collisions", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  const active = await signInDevice(anon, member);
  const expired = await signInDevice(anon, member);
  const expiredId = await sessionId(expired);
  app.db
    .update(deviceSessions)
    .set({ expiresAt: Date.now() - 1000 })
    .where(eq(deviceSessions.id, expiredId))
    .run();
  expect((await admin.request("POST", "/api/admin/settings/revoke-device-sessions", {}, { origin: ORIGIN })).json()).toEqual({ revoked: 1 });
  expect((await current(active.access_token)).error).toBe("session_revoked");
  expect((await current(expired.access_token)).error).toBe("session_expired");
  expect(app.db.select().from(deviceSessions).all()).toHaveLength(0);
  expect((await admin.request("POST", "/api/admin/settings/revoke-device-sessions", {}, { origin: ORIGIN })).json()).toEqual({ revoked: 0 });
  purgeDeviceSessions(app.db);

  const again = await signInDevice(anon, member);
  const memberId = await member.id();
  expect((await admin.patch(`/api/admin/users/${memberId}`, { disabled: true })).statusCode).toBe(200);
  expect((await admin.patch(`/api/admin/users/${memberId}`, { disabled: false })).statusCode).toBe(200);
  expect((await current(again.access_token)).error).toBe("session_revoked");
});

it("a well-formed token that never existed is unknown; an expired, purged session cannot be deleted by id any more", async () => {
  expect((await current("nm_at_" + "x".repeat(43))).error).toBe("bad_token");
  expect((await refresh("nm_rt_" + "x".repeat(43))).error_reason).toBe("unknown_refresh_token");
  const pair = await signInDevice(anon, admin);
  const id = await sessionId(pair);
  app.db
    .update(deviceSessions)
    .set({ expiresAt: Date.now() - 1000 })
    .where(eq(deviceSessions.id, id))
    .run();
  purgeDeviceSessions(app.db);
  expect((await current(pair.access_token)).error).toBe("session_expired");
  // Before maintenance this DELETE returned 204. After it, the same request is 404: expiry writes no audit row.
  expect((await admin.request("DELETE", `${PATH}/${id}`, undefined, { origin: ORIGIN })).statusCode).toBe(404);
});

it("keeps the existing third-party display-name registration behavior", async () => {
  for (const name of ["Nibloft for іPad", "Nibl0ft for iPad", "Nibloft iPad​ app"]) {
    const res = await anon.post("/api/oauth/register", { client_name: name, redirect_uris: ["https://fixture-agent.example/callback"] });
    expect({ name, status: res.statusCode }).toEqual({ name, status: name.includes("​") ? 400 : 201 });
  }
});
