import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { MobileRouteScope } from "../src/mobile/access.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
beforeEach(async () => {
  app = await makeApp();
  app.route({
    method: "GET",
    url: "/api/mobile/v1/transport-test/page/:id",
    config: {
      mobileScopes: [
        {
          credentials: "device",
          methods: ["GET"],
          kind: "page",
          param: "id",
          minimum: "viewer",
          guests: { method: "GET", route: "/api/pages/:id" },
        } as MobileRouteScope,
      ],
    },
    exposeHeadRoute: false,
    handler: async (req) => ({ grant: req.mobileGrant }),
  });
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("enforces the same mobile scope over an HTTP socket", async () => {
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const token = (await signInDevice(anon, admin)).access_token;
  const page = await admin.createPage(await admin.personalWorkspace(), "P");
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const out: Record<string, string> = {};
  const f = async (name: string, path: string, init: RequestInit = {}) => {
    const r = await fetch(base + path, { redirect: "manual", ...init });
    out[name] = `${r.status} ${(await r.text()).slice(0, 80)}`;
  };
  const auth = { authorization: `Bearer ${token}` };
  await f("page ok", `/api/mobile/v1/transport-test/page/${page}`, { headers: auth });
  await f("page unknown", `/api/mobile/v1/transport-test/page/nope`, { headers: auth });
  await f("page no token", `/api/mobile/v1/transport-test/page/${page}`);
  await f("page query token", `/api/mobile/v1/transport-test/page/${page}?access_token=${token}`);
  await f("page POST", `/api/mobile/v1/transport-test/page/${page}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
  await f("legacy pages", `/api/pages/${page}`, { headers: auth });
  await f("case variant", `/API/mobile/v1/r2h/page/${page}`, { headers: auth });
  await f("trailing slash", `/api/mobile/v1/transport-test/page/${page}/`, { headers: auth });
  await f("double slash", `//api/mobile/v1/transport-test/page/${page}`, { headers: auth });
  await f("dot segments", `/api/mobile/v1/transport-test/page/../../../../pages/${page}`, { headers: auth });
  await f("encoded dots", `/api/mobile/v1/transport-test/page/%2e%2e%2f%2e%2e%2fpages%2f${page}`, { headers: auth });
  await f("semicolon", `/api/mobile/v1/transport-test/page/${page};x=1`, { headers: auth });
  // WebSocket upgrade with a device token on the collab endpoint
  const upgrade = await new Promise<string>((resolve) => {
    const req = http.request(base + "/collab", {
      headers: { ...auth, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    req.on("upgrade", () => resolve("UPGRADED"));
    req.on("response", (res) => resolve(`response ${res.statusCode}`));
    req.on("error", (e) => resolve("error " + e.message));
    req.end();
  });
  out["ws collab"] = upgrade;
  expect(out["page ok"]).toContain("200");
  expect(out["page query token"]).toMatch(/^401/);
  expect(out["ws collab"]).toBe("response 403");
  expect(out["page unknown"]).toMatch(/^404/);
  expect(out["page no token"]).toMatch(/^401/);
  expect(out["legacy pages"]).toMatch(/^403/);
  for (const variant of ["case variant", "trailing slash", "double slash", "dot segments", "encoded dots", "semicolon", "page POST"]) {
    expect(out[variant], variant).toMatch(/^40[34]/);
  }
});
