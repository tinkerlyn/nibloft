import { afterEach, expect, it } from "vitest";
import { ADMIN, Client, makeApp } from "./helpers.js";
import type { FastifyInstance, HTTPMethods } from "fastify";

let app: FastifyInstance;
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("preserves legacy Origin admission across routes and credential types", async () => {
  app = await makeApp(undefined, {});
  const browser = new Client(app);
  expect((await browser.post("/api/setup", ADMIN)).statusCode).toBe(200);
  const space = await browser.personalWorkspace();
  const tok = (await browser.post("/api/tokens", { name: "T", workspaceIds: [space], readOnly: false, expiresInDays: null })).json().token as string;
  const origins = [undefined, "https://evil.test", "http://localhost:3000", "null"];
  const targets: [HTTPMethods, string][] = [
    ["POST", "/api/pages"],
    ["PATCH", "/api/pages/x"],
    ["DELETE", "/api/pages/x"],
    ["POST", "/api/mobile/v1/sessions/authorize"],
    ["DELETE", "/api/mobile/v1/sessions/x"],
    ["POST", "/api/oauth/token"],
    ["POST", "/api/oauth/register"],
    ["POST", "/api/oauth/authorize"],
    ["POST", "/api/mobile/v1/unknown-thing"],
    ["PUT", "/api/mobile/discovery"],
    ["POST", "/api/mobile/discovery"],
    ["GET", "/api/mobile/discovery"],
    ["POST", "/api/auth/login"],
    ["POST", "/mcp"],
    ["POST", "/api/scim/v2/Users"],
    ["PUT", "/api/anything-unmatched"],
  ];
  const out: Record<string, string> = {};
  for (const [method, url] of targets) {
    for (const o of origins) {
      for (const [who, headers] of [
        ["cookie", { cookie: browser.cookie }],
        ["apiToken", { authorization: `Bearer ${tok}` }],
        ["anon", {}],
      ] as const) {
        const r = await app.inject({ method, url, headers: { ...headers, ...(o ? { origin: o } : {}), "content-type": "application/json" }, payload: "{}" });
        let code = "";
        try {
          code = r.json().error ?? "";
        } catch {
          code = "";
        }
        out[`${method} ${url} origin=${o ?? "-"} ${who}`] = `${r.statusCode}:${code}`;
      }
    }
  }
  expect(Object.keys(out)).toHaveLength(192);
  expect(out).toMatchSnapshot();
}, 120_000);
