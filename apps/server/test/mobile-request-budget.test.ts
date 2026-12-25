import type { FastifyInstance } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileRouteScope } from "../src/mobile/access.js";
import { DISCOVERY_REQUESTS_PER_MINUTE } from "../src/mobile/discovery.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";

const CHECK = "/api/mobile/v1/budget-test";
const LIMIT = vi.hoisted(() => {
  // The app reads this setting at import time. Twelve requests cover every shape in the mixed budget.
  const limit = process.env.API_RATE_LIMIT ?? "12";
  vi.stubEnv("API_RATE_LIMIT", limit);
  return Number(limit);
});
let app: FastifyInstance;
let admin: Client;
let anon: Client;
const scope = {
  credentials: "device",
  methods: ["GET"],
  minimum: "viewer",
  param: "id",
  kind: "page",
  guests: { method: "GET", route: "/api/pages/:id" },
} as const;

beforeEach(async () => {
  app = await makeApp();
  app.route({
    method: "GET",
    url: CHECK + "/page/:id",
    exposeHeadRoute: false,
    config: { mobileScopes: [scope as MobileRouteScope] },
    handler: async () => ({ ok: true }),
  });
  app.route({
    method: "POST",
    url: CHECK + "/write",
    exposeHeadRoute: false,
    config: { mobileScopes: [{ credentials: "device", methods: ["POST"], kind: "account", target: "self", minimum: "full", guests: false }] },
    handler: async () => ({ ok: true }),
  });
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});
afterAll(() => {
  vi.unstubAllEnvs();
});

it("every kind of refused request spends the same budget; another device and anonymous traffic are unaffected", async () => {
  const other = await inviteUser(app, admin, { name: "M", email: "m@example.com", password: "member-password" });
  const a = (await signInDevice(anon, admin)).access_token;
  const sameUserOtherDevice = (await signInDevice(anon, admin)).access_token;
  const otherUser = (await signInDevice(anon, other)).access_token;
  const mix = [
    (t: string) => anon.request("GET", "/api/pages/anything", undefined, bearer(t)), // out of scope
    (t: string) => anon.request("GET", `${CHECK}/page/unknown`, undefined, bearer(t)), // unknown id
    (t: string) => anon.request("GET", `${CHECK}/page/${"x".repeat(64)}`, undefined, bearer(t)), // junk id
    (t: string) => anon.request("POST", `${CHECK}/write`, {}, { ...bearer(t), origin: "https://evil.test" }), // bad origin
    (t: string) => anon.request("DELETE", `${CHECK}/page/unknown`, undefined, bearer(t)), // undeclared method
    (t: string) => anon.request("GET", `${CHECK}/nope`, undefined, bearer(t)), // unmatched route
  ];
  for (let i = 0; i < LIMIT; i++) await mix[i % mix.length]!(a);
  const after = await anon.request("GET", `${CHECK}/page/unknown`, undefined, bearer(a));
  expect(after.statusCode).toBe(429);
  // anonymous / invalid-token traffic and other devices
  for (let i = 0; i < 50; i++) await anon.request("GET", `${CHECK}/page/x`, undefined, bearer("nm_at_" + "A".repeat(40)));
  for (let i = 0; i < 50; i++) await anon.request("GET", `${CHECK}/page/x`);
  const b = await anon.request("GET", `${PATH}/current`, undefined, bearer(sameUserOtherDevice));
  const c = await anon.request("GET", `${PATH}/current`, undefined, bearer(otherUser));
  expect(b.statusCode).toBe(200);
  expect(c.statusCode).toBe(200);
});

it("unknown / expired token requests are not charged to anyone; rotation keeps the budget; cookie header cannot reset it", async () => {
  const pair = await signInDevice(anon, admin);
  for (let i = 0; i < LIMIT; i++) await anon.request("GET", "/api/pages/anything", undefined, { ...bearer(pair.access_token), cookie: admin.cookie });
  expect((await anon.request("GET", `${PATH}/current`, undefined, bearer(pair.access_token))).statusCode).toBe(429);
  const refreshed = await anon.post("/api/oauth/token", {
    grant_type: "refresh_token",
    client_id: MOBILE_CLIENT_ID,
    refresh_token: pair.refresh_token,
    refresh_request_id: "A".repeat(43),
  });
  expect(refreshed.statusCode, refreshed.body).toBe(200);
  const after = await anon.request("GET", `${PATH}/current`, undefined, bearer(refreshed.json().access_token));
  expect(after.statusCode).toBe(429);
  // A different session (fresh sign-in) is a fresh budget: sessions are the key, not users or IPs.
  const fresh = await signInDevice(anon, admin);
  expect((await anon.request("GET", `${PATH}/current`, undefined, bearer(fresh.access_token))).statusCode).toBe(200);
});

it("anonymous and invalid-token traffic cannot consume another session budget", async () => {
  const token = (await signInDevice(anon, admin)).access_token;
  let last = 0;
  for (let i = 0; i < LIMIT + 20; i++) last = (await anon.request("GET", `${CHECK}/page/x`, undefined, bearer("nm_at_" + "B".repeat(43)))).statusCode;
  expect(last).toBe(401);
  let last2 = 0;
  for (let i = 0; i < LIMIT + 20; i++) last2 = (await anon.request("GET", `${CHECK}/page/x`)).statusCode;
  expect(last2).toBe(401);
  expect((await anon.request("GET", `${PATH}/current`, undefined, bearer(token))).statusCode).toBe(200);
});

// Each request shape exhausts a fresh device budget. Leave time for the full suite to run alongside it.
it("which request shapes are charged (one at a time)", async () => {
  const shapes: Record<string, (t: string) => Promise<{ statusCode: number }>> = {
    outOfScope: (t) => anon.request("GET", "/api/pages/anything", undefined, bearer(t)),
    unknownId: (t) => anon.request("GET", `${CHECK}/page/unknown`, undefined, bearer(t)),
    junkId: (t) => anon.request("GET", `${CHECK}/page/${"x".repeat(5000)}`, undefined, bearer(t)),
    badOrigin: (t) => anon.request("POST", `${CHECK}/write`, {}, { ...bearer(t), origin: "https://evil.test" }),
    undeclaredMethod: (t) => anon.request("DELETE", `${CHECK}/page/unknown`, undefined, bearer(t)),
    unmatchedMobileRoute: (t) => anon.request("GET", `${CHECK}/nope`, undefined, bearer(t)),
    unmatchedApiRoute: (t) => anon.request("GET", `/api/nope-nothing`, undefined, bearer(t)),
    unmatchedNonApi: (t) => anon.request("GET", `/nothing-here`, undefined, bearer(t)),
    head: (t) => anon.request("HEAD", `${CHECK}/page/unknown`, undefined, bearer(t)),
    options: (t) => anon.request("OPTIONS", `${CHECK}/page/unknown`, undefined, bearer(t)),
    ws: (t) => anon.request("GET", `/api/collab`, undefined, { ...bearer(t), upgrade: "websocket", connection: "upgrade" }),
    capabilities: (t) => anon.request("GET", `/api/capabilities`, undefined, bearer(t)),
    discovery: (t) => anon.request("GET", `/api/mobile/discovery`, undefined, bearer(t)),
    mcp: (t) => anon.request("POST", `/mcp`, {}, bearer(t)),
    static: (t) => anon.request("GET", `/`, undefined, bearer(t)),
  };
  for (const [name, fn] of Object.entries(shapes)) {
    const token = (await signInDevice(anon, admin)).access_token;
    const first = (await fn(token)).statusCode;
    let n = 1;
    let hit = false;
    const requestLimit = name === "discovery" ? DISCOVERY_REQUESTS_PER_MINUTE : LIMIT;
    while (n < requestLimit + 5) {
      const r = await fn(token);
      n++;
      if (r.statusCode === 429) {
        hit = true;
        break;
      }
    }
    if (name === "discovery") {
      expect(first).toBe(200);
      expect(hit).toBe(true);
      expect((await anon.request("GET", `${PATH}/current`, undefined, bearer(token))).statusCode).toBe(200);
    } else if (first === 414) {
      expect(hit).toBe(false);
      expect((await anon.request("GET", `${PATH}/current`, undefined, bearer(token))).statusCode).toBe(200);
    } else {
      expect(hit, name).toBe(true);
      expect(n, name).toBe(LIMIT + 1);
    }
  }
}, 15_000);
