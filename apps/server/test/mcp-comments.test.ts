// Comments through MCP: what the API gives the person of the token, in the spaces the token reaches, and nothing else.
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CommentFile, CommentThread } from "@nibloft/shared";
import { commentFileSign } from "@nibloft/shared/comment-format";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as commentLists from "../src/comments.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

vi.mock("../src/comments.js", { spy: true });

const NAMES = ["add_comment", "read_comments", "reply_to_comment", "resolve_comment"];
let app: FastifyInstance;
let base: string;
/** Owns both spaces. Alice may comment in the first, Victor may read it. */
let boris: Client;
let alice: Client;
let victor: Client;
let team: string;
let secret: string;
let page: string;
let hidden: string;

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
async function connect(by: Client, workspaceIds: string[], readOnly = false) {
  const { token } = ok(await by.post("/api/tokens", { name: "Claude", workspaceIds, readOnly, expiresInDays: null }));
  const client = new McpClient({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const call = async (client: McpClient, name: string, args: Record<string, unknown>) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: res.isError ?? false, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
};
const say = async (by: Client, on: string, input: object) => ok<{ thread: CommentThread }>(await by.post(`/api/pages/${on}/comments`, input)).thread;
const threads = async (by: Client, on = page) => ok<{ threads: CommentThread[] }>(await by.get(`/api/pages/${on}/comments`)).threads;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  const member = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `${name}-password`, locale: "en" });
  [alice, victor] = [await member("Alice"), await member("Victor")];
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  secret = ok(await boris.post("/api/workspaces", { name: "Secret" })).workspace.id;
  for (const [who, role] of [[alice, "commenter"], [victor, "viewer"]] as const)
    ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await who.id(), role }));
  page = await boris.createPage(team, "Agenda");
  hidden = await boris.createPage(secret, "Merger plans");
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterEach(async () => {
  vi.mocked(commentLists.listComments).mockReset();
  await app.close();
});

describe("comments through MCP", () => {
  it("are read with their author, date, text as it is, reactions and the names of files", async () => {
    const mark = "--x";
    const sent = await alice.request(
      "POST",
      `/api/pages/${page}/comments/files`,
      Buffer.from(`--${mark}\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--${mark}--\r\n`),
      { "content-type": `multipart/form-data; boundary=${mark}` },
    );
    const { file } = ok<{ file: CommentFile }>(sent);
    const body = `**Look** at <@${await boris.id()}>: ${commentFileSign(file.id)}`;
    const thread = await say(alice, page, { body, format: "markdown", files: [file.id] });
    const plain = await say(boris, page, { body: "**not bold**" });
    ok(await boris.put(`/api/comments/${thread.comments[0]!.id}/reactions/thumbs_up`, {}));
    ok(await boris.post(`/api/comments/threads/${plain.id}/resolve`, { resolved: true }));

    const client = await connect(boris, [team], true);
    const read = (await call(client, "read_comments", { pageId: page })).json();
    expect(read).toEqual([
      {
        threadId: thread.id,
        comments: [
          {
            ...{ id: thread.comments[0]!.id, author: { id: await alice.id(), name: "Alice" }, createdAt: thread.comments[0]!.createdAt, format: "markdown", text: body },
            files: [{ name: "notes.txt", type: "text/plain", size: 5, url: `http://localhost:3000${file.url}` }],
            reactions: { "👍": ["Boris"] },
          },
        ],
      },
      { threadId: plain.id, resolved: { at: expect.any(String), by: "Boris" }, comments: [expect.objectContaining({ format: "plain", text: "**not bold**" })] },
    ]);
    expect((await call(client, "read_comments", { pageId: page, openOnly: true })).json()).toHaveLength(1);
  });

  it("are written, answered, resolved and reopened in the person's name", async () => {
    const client = await connect(alice, [team]);
    const added = (await call(client, "add_comment", { pageId: page, text: `Is **this** right, <@${await boris.id()}>?` })).json();
    expect(added.comment).toMatchObject({ author: { name: "Alice" }, format: "markdown", createdAt: expect.any(String) });
    const answered = (await call(client, "reply_to_comment", { threadId: added.threadId, text: "It *is*.", format: "plain" })).json();
    expect(answered).toMatchObject({ threadId: added.threadId, comment: { format: "plain", text: "It *is*." } });
    expect((await threads(boris)).map(({ comments }) => comments.map(({ format }) => format))).toEqual([["markdown", "plain"]]);
    expect(ok(await boris.get("/api/comments/notifications")).notifications).toMatchObject([{ kind: "mention", actorName: "Alice" }]);
    expect((await call(client, "resolve_comment", { threadId: added.threadId })).json()).toEqual({ threadId: added.threadId, resolved: true });
    expect((await threads(boris))[0]!.resolvedByName).toBe("Alice");
    await call(client, "resolve_comment", { threadId: added.threadId, resolved: false });
    expect((await threads(boris))[0]!.resolvedAt).toBeNull();
    expect(ok(await alice.get("/api/tokens/activity")).activity.map(({ action }: { action: string }) => action)).toEqual([
      ...["comment.resolve", "comment.resolve", "comment.add", "comment.add"],
    ]);
  });

  it("of an item are found by its key", async () => {
    const { database } = ok(await boris.post("/api/databases", { workspaceId: team, title: "Tasks" }));
    ok(await boris.post(`/api/databases/${database.id}/properties`, { name: "ID", type: "unique_id", config: { prefix: "WEB" } }));
    const { row } = ok(await boris.post(`/api/databases/${database.id}/rows`, { title: "Fix login" }));
    const client = await connect(boris, [team]);
    expect((await call(client, "add_comment", { pageId: "WEB-1", text: "Done?" })).error).toBe(false);
    expect((await threads(boris, row.id))[0]!.comments[0]!.body).toBe("Done?");
    expect((await call(client, "read_comments", { pageId: "WEB-1" })).json()).toHaveLength(1);
  });

  it("stay within the spaces of the token, and nothing tells of the others", async () => {
    const there = await say(boris, hidden, { body: "Nobody may know" });
    const client = await connect(boris, [team]);
    const missing = "00000000-0000-4000-8000-000000000000";
    for (const [name, args, none] of [
      ["read_comments", { pageId: hidden }, { pageId: missing }],
      ["add_comment", { pageId: hidden, text: "x" }, { pageId: missing, text: "x" }],
      ["reply_to_comment", { threadId: there.id, text: "x" }, { threadId: missing, text: "x" }],
      ["resolve_comment", { threadId: there.id }, { threadId: missing }],
    ] as const) {
      const [refused, unknown] = [await call(client, name, args), await call(client, name, none)];
      expect([refused.error, refused.text]).toEqual([true, unknown.text]);
    }
    expect(await threads(boris, hidden)).toMatchObject([{ resolvedAt: null, comments: [{ body: "Nobody may know" }] }]);
    // A link to a page out of reach is an id, without key or title.
    await say(boris, page, { body: `See [x](/page/${hidden})`, format: "markdown" });
    const { text } = await call(client, "read_comments", { pageId: page });
    expect(text).toContain(`[@](/page/${hidden})`);
    expect(text).not.toContain("Merger");
  });

  it("are reached by an id alone, not by one with more of an address in it", async () => {
    const thread = await say(boris, page, { body: "Hello" });
    const client = await connect(boris, [team]);
    for (const threadId of [`${thread.id}/resolve?x=`, `${thread.id}/replies?x=`, `../${thread.comments[0]!.id}`, "..", ".", `${thread.id}%2Freplies`])
      for (const name of ["reply_to_comment", "resolve_comment"]) expect((await call(client, name, { threadId, text: "x" })).error, `${name} ${threadId}`).toBe(true);
    for (const pageId of [`${page}/comments?x=`, `../pages/${page}`, "..", `${page}#`])
      for (const name of ["read_comments", "add_comment"]) expect((await call(client, name, { pageId, text: "x" })).error, `${name} ${pageId}`).toBe(true);
    expect(await threads(boris)).toMatchObject([{ resolvedAt: null, comments: [{ body: "Hello" }] }]);
    expect((await threads(boris))[0]!.comments).toHaveLength(1);
  });

  it("are only read with a token that may only read, and only written by who may comment", async () => {
    const thread = await say(boris, page, { body: "Hello" });
    const names = async (client: McpClient) => (await client.listTools()).tools.map(({ name }) => name).filter((name) => NAMES.includes(name)).sort();
    const reading = await connect(boris, [team], true);
    expect(await names(reading)).toEqual(["read_comments"]);
    expect((await call(reading, "add_comment", { pageId: page, text: "x" })).error).toBe(true);
    const viewer = await connect(victor, [team]);
    expect(await names(viewer)).toEqual(NAMES);
    expect((await call(viewer, "read_comments", { pageId: page })).json()).toHaveLength(1);
    for (const [name, args] of [
      ["add_comment", { pageId: page, text: "x" }],
      ["reply_to_comment", { threadId: thread.id, text: "x" }],
      ["resolve_comment", { threadId: thread.id }],
    ] as const)
      expect((await call(viewer, name, args)).error, name).toBe(true);
    expect(await threads(boris)).toMatchObject([{ resolvedAt: null, comments: [{ body: "Hello" }] }]);
  });

  it("are those that the one list of comments gives", async () => {
    const thread = await say(boris, page, { body: "From before" });
    ok(await boris.post(`/api/comments/threads/${thread.id}/replies`, { body: "Since then" }));
    const { listComments } = await vi.importActual<typeof commentLists>("../src/comments.js");
    vi.mocked(commentLists.listComments).mockImplementation((db, asked) => listComments(db, asked).filter(({ row }) => row.body !== "From before"));
    const { text } = await call(await connect(alice, [team]), "read_comments", { pageId: page });
    expect(text).toContain("Since then");
    expect(text).not.toContain("From before");
  });
});
