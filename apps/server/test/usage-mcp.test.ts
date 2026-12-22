import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { rpcRequests } from "../src/mcp.js";
import { patchPolicy, workspaceScope, type PolicyScope } from "../src/policy.js";
import { isViaMcp, periodUsage } from "../src/usage-limits.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let personal: string;
let owner: PolicyScope;
let base: string;
let viaMcp = 0;

beforeEach(async () => {
  viaMcp = 0;
  app = await makeApp();
  app.addHook("onRequest", async (req) => {
    if (isViaMcp(req.headers)) viaMcp++;
  });
  boris = await setupAdmin(app);
  personal = await boris.personalWorkspace();
  owner = workspaceScope(app.db, personal);
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

const rpc = (bearer: string, body: unknown) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });
const listTools = (bearer: string, id = 1) => rpc(bearer, { jsonrpc: "2.0", id, method: "tools/list" });
const token = async () =>
  (await boris.post("/api/tokens", { name: "Claude", workspaceIds: [personal], readOnly: true, expiresInDays: null })).json().token as string;
const month = () => new Date().toISOString().slice(0, 7);

describe("MCP usage limits", () => {
  it("counts each request of a token and answers as before while nothing is set", async () => {
    const bearer = await token();
    for (let i = 0; i < 3; i++) expect((await listTools(bearer, i)).status).toBe(200);
    // Notifications and answers to the server are not requests.
    expect((await rpc(bearer, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect(
      (
        await rpc(bearer, [
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ])
      ).status,
    ).toBe(200);
    expect(periodUsage(app.db, owner, month()).mcp.calls).toBe(5);
    expect(periodUsage(app.db, owner, month()).api.calls).toBe(0);
  });

  it("refuses while the MCP switch is off, and keeps the API's apart", async () => {
    const bearer = await token();
    patchPolicy(app.db, owner, 0, { features: { mcp: false, api: true } });
    const res = await listTools(bearer);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32002, data: { code: "mcp_off" }, message: expect.stringContaining("L’accès à MCP est désactivé") },
      id: null,
    });
    expect(periodUsage(app.db, owner, month()).mcp.calls).toBe(0);
    // The same token still reaches the API's own switch, which this change leaves to the server's request hook.
    patchPolicy(app.db, owner, 1, { features: { mcp: true } });
    expect((await listTools(bearer)).status).toBe(200);
  });

  it("limits requests per minute, saying when to come back", async () => {
    const bearer = await token();
    patchPolicy(app.db, owner, 0, { limits: { mcpCallsPerMinute: 2 } });
    vi.useFakeTimers({ toFake: ["Date"] });
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    vi.setSystemTime(minute + 20_000);
    expect((await listTools(bearer)).status).toBe(200);
    // A batch of two does not fit in what is left, and counts for nothing.
    const batch = await rpc(bearer, [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    expect(batch.status).toBe(429);
    expect((await listTools(bearer)).status).toBe(200);
    const res = await listTools(bearer);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("40");
    expect(res.headers.get("access-control-expose-headers")).toContain("retry-after");
    expect(await res.json()).toMatchObject({ error: { code: -32003, data: { code: "too_many_requests", limit: 2, retryAfterSeconds: 40 } } });
    expect(periodUsage(app.db, owner, month()).mcp.calls).toBe(2);
    vi.setSystemTime(minute + 60_000);
    expect((await listTools(bearer)).status).toBe(200);
  });

  it("marks the calls the tools make to the API, so that they are not counted twice", async () => {
    const bearer = await token();
    const res = await rpc(bearer, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_spaces", arguments: {} } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: { content: expect.any(Array) } });
    expect(viaMcp).toBe(1);
    expect(periodUsage(app.db, owner, month())).toMatchObject({ api: { calls: 0 }, mcp: { calls: 1 } });
    // From outside the header means nothing.
    const direct = await fetch(`${base}/api/workspaces`, { headers: { authorization: `Bearer ${bearer}`, "x-nibloft-via-mcp": "yes" } });
    expect(direct.status).toBe(200);
    expect(viaMcp).toBe(1);
    expect(periodUsage(app.db, owner, month())).toMatchObject({ api: { calls: 1 }, mcp: { calls: 1 } });
  });

  it("counts a body by the requests that expect an answer", () => {
    expect(rpcRequests({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toBe(1);
    expect(rpcRequests({ jsonrpc: "2.0", method: "notifications/initialized" })).toBe(0);
    expect(rpcRequests({ jsonrpc: "2.0", id: 1, result: {} })).toBe(0);
    expect(rpcRequests([{ id: 1, method: "a" }, { id: 2, method: "b" }, { method: "c" }, null, "x"])).toBe(2);
    expect(rpcRequests(undefined)).toBe(0);
  });
});
