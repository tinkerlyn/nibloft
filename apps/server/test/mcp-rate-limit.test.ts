import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

/** The limit of a token and the tool calls of the MCP route, each of which makes several requests. */

const LIMIT = 40;
// The app reads this setting at import time.
vi.hoisted(() => vi.stubEnv("API_RATE_LIMIT", "40"));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
let boris: Client;
let personal: string;
let base: string;

beforeAll(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  personal = await boris.personalWorkspace();
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

/** A token of its own, with its own budget, and a client that uses it. */
async function connect() {
  const made = await boris.post("/api/tokens", { name: "Claude", workspaceIds: [personal], readOnly: false, expiresInDays: null });
  const bearer = made.json().token as string;
  const client = new McpClient({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  const request = () => app.inject({ url: "/api/workspaces", headers: { authorization: `Bearer ${bearer}` } });
  /** Requests of its own until one is left in the minute. */
  const useAllButOne = async () => {
    for (let i = 1; i < LIMIT; i++) expect((await request()).statusCode).toBe(200);
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: res.isError ?? false, text: res.content[0]!.text };
  };
  return { client, call, request, useAllButOne };
}

const database = async (title: string) => (await boris.post("/api/databases", { workspaceId: personal, parentId: null, title })).json().database.id as string;
const load = async (id: string) => (await boris.get(`/api/databases/${id}`)).json().database;

describe("a tool call and the limit of its token", () => {
  it("runs a call through that the limit let in, counts all of its requests and refuses the next call whole", async () => {
    const items = await database("Items");
    const { client, call, request, useAllButOne } = await connect();
    await useAllButOne();
    const made = await call("create_view", { databaseId: items, name: "Board", layout: "board" });
    expect(made.error, made.text).toBe(false);
    expect((await load(items)).views.find((v: { name: string }) => v.name === "Board")).toMatchObject({ type: "board" });

    const before = await load(items);
    const next = await call("create_row_template", { databaseId: items, title: "Bug" });
    expect(next.error, next.text).toBe(true);
    expect((await load(items)).templates).toEqual(before.templates);
    expect((await request()).statusCode).toBe(429);
    await client.close();
  });

  it("leaves no half-made row template or database", async () => {
    const items = await database("Items");
    const first = await connect();
    await first.useAllButOne();
    const template = await first.call("create_row_template", { databaseId: items, title: "Bug", markdown: "Steps to see it", isDefault: true });
    expect(template.error, template.text).toBe(false);
    const after = await load(items);
    expect(after.templates).toMatchObject([{ title: "Bug" }]);
    expect(after.defaultTemplateId).toBe(after.templates[0].id);
    await first.client.close();

    const second = await connect();
    await second.useAllButOne();
    const columns = ["One", "Two", "Three"].map((name) => ({ name, type: "text" }));
    const whole = await second.call("create_database", { spaceId: personal, title: "Whole", columns });
    expect(whole.error, whole.text).toBe(false);
    expect((await load(JSON.parse(whole.text).id)).properties.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(["One", "Two", "Three"]));
    await second.client.close();
  });
});
