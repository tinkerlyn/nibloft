// A comment with formatting that an iPad writes: stored as the browser's is, under the same rules.
import { mobileCommandResultsSchema, type CommentThread, type MobilePersonalCommand } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { commentLinks, comments } from "../src/db/schema.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, prefix } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const names = ["Boris", "Alice", "Victor", "Olga", "Greta"] as const;
type Name = (typeof names)[number];
let app: FastifyInstance;
/** Boris owns the space, Alice may comment in it, Victor read; Olga isn't in it, Greta may comment on one item. */
const browsers = {} as Record<Name, Client>;
const devices = {} as Record<Name, TokenPair>;
let team: string;
let page: string;
let item: string;

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const post = (who: Name, ...commands: MobilePersonalCommand[]) =>
  new Client(app).post(prefix + "/commands", { incarnation: mobileGeneration(app.db), commands }, bearer(devices[who].access_token));
const send = async (who: Name, ...commands: MobilePersonalCommand[]) => mobileCommandResultsSchema.parse(ok(await post(who, ...commands))).outcomes;
const stored = (id: string) => app.db.select({ body: comments.body, format: comments.format }).from(comments).where(eq(comments.id, id)).get();
const create = (body: string, format?: "plain" | "markdown", pageId = page) =>
  edit("comment.create", { id: randomUUID(), commentId: randomUUID(), pageId, body, ...(format && { format }) });
const applied = { outcome: "applied" };
const noPermission = { outcome: "refused", reason: "no_permission" };

beforeAll(async () => {
  app = await makeApp();
  browsers.Boris = await setupAdmin(app);
  for (const name of names.slice(1))
    browsers[name] = await inviteUser(app, browsers.Boris, { name, email: `${name}@example.com`, password: `${name}-password`, locale: "en" });
  team = ok(await browsers.Boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const [name, role] of [["Alice", "commenter"], ["Victor", "viewer"]] as const)
    ok(await browsers.Boris.put(`/api/workspaces/${team}/members`, { userId: await browsers[name].id(), role }));
  page = await browsers.Boris.createPage(team, "Agenda");
  const database = ok(await browsers.Boris.post("/api/databases", { workspaceId: team, title: "Tasks" })).database.id;
  item = ok(await browsers.Boris.post(`/api/databases/${database}/rows`, { title: "One" })).row.id;
  ok(await browsers.Boris.put(`/api/pages/${item}/shares`, { userId: await browsers.Greta.id(), role: "commenter" }));
  for (const name of names) devices[name] = await signInDevice(new Client(app), browsers[name]);
});
afterAll(async () => {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

describe("a formatted comment from an iPad", () => {
  it("is stored as the browser's is, with its links, and gives them no words of the writer's", async () => {
    const body = `**Ship** [Boris' secret](/page/${item}) and [this](${app.config.appUrl}/page/${page})`;
    const command = create(body, "markdown");
    expect(await send("Alice", command)).toMatchObject([applied]);
    const thread = ok<{ thread: CommentThread }>(await browsers.Alice.post(`/api/pages/${page}/comments`, { body, format: "markdown" })).thread;
    expect(stored(command.payload.commentId)).toEqual({ body: thread.comments[0]!.body, format: "markdown" });
    expect(stored(command.payload.commentId)!.body).not.toContain("secret");
    const links = (id: string) => app.db.select({ targetId: commentLinks.targetId }).from(commentLinks).where(eq(commentLinks.commentId, id)).all().map(({ targetId }) => targetId).sort();
    expect(links(command.payload.commentId)).toEqual([item, page].sort());

    const reply = edit("comment.reply", { id: command.payload.id, body: `- [x](/page/${item})`, format: "markdown" });
    const [outcome] = await send("Boris", reply);
    const id = outcome?.outcome === "applied" ? String(outcome.target.fields.commentId!.value) : "";
    expect(stored(id)).toMatchObject({ format: "markdown" });
    expect(links(id)).toEqual([item]);
  });

  it("is plain without a format, as older iPads send it", async () => {
    const command = create("**not bold**");
    const reply = edit("comment.reply", { id: command.payload.id, body: "- no list" }, {}, undefined, [command.id]);
    const [, second] = await send("Alice", command, reply);
    expect(stored(command.payload.commentId)).toEqual({ body: "**not bold**", format: "plain" });
    expect(stored(second?.outcome === "applied" ? String(second.target.fields.commentId!.value) : "")).toEqual({ body: "- no list", format: "plain" });
  });

  it("changes its format with its text, or keeps it when the iPad does not say one", async () => {
    const command = create("**a**", "markdown");
    await send("Alice", command);
    const revision = async () => {
      const read = ok(await new Client(app).request("GET", `${prefix}/comments/page?id=${page}&incarnation=${mobileGeneration(app.db)}`, undefined, bearer(devices.Alice.access_token)));
      const all = (read.threads as CommentThread[]).flatMap(({ comments }) => comments as unknown as { id: string; format?: string; target: { fields: { body: { revision: string } } } }[]);
      return all.find(({ id }) => id === command.payload.commentId)!.target.fields.body.revision;
    };
    const change = async (body: string, format?: "plain" | "markdown") =>
      send("Alice", edit("comment.edit", { id: command.payload.commentId, body, ...(format && { format }) }, { body: await revision() } as never));
    expect(await change("*b*")).toMatchObject([applied]);
    expect(stored(command.payload.commentId)).toEqual({ body: "*b*", format: "markdown" });
    expect(await change("b", "plain")).toMatchObject([applied]);
    expect(stored(command.payload.commentId)).toEqual({ body: "b", format: "plain" });
    expect(await change("*c*")).toMatchObject([applied]);
    expect(stored(command.payload.commentId)).toEqual({ body: "*c*", format: "plain" });
    expect(await change("*c*", "markdown")).toMatchObject([applied]);
    expect(stored(command.payload.commentId)).toEqual({ body: "*c*", format: "markdown" });
  });

  it("arrives once, and its key is good for no other form of it", async () => {
    const command = create("**once**", "markdown");
    expect(await send("Alice", command)).toMatchObject([applied]);
    expect(await send("Alice", command)).toMatchObject([applied]);
    expect(app.db.select().from(comments).where(eq(comments.body, "**once**")).all()).toHaveLength(1);
    const { format: _, ...payload } = command.payload;
    const other = await post("Alice", { ...command, payload } as MobilePersonalCommand);
    expect([other.statusCode, other.json().outcomes?.[0]?.outcome, other.json().error]).not.toContainEqual("applied");
    expect(stored(command.payload.commentId)).toEqual({ body: "**once**", format: "markdown" });
  });

  it("is for whoever may comment on the page, and for nobody else", async () => {
    for (const who of ["Victor", "Olga", "Greta"] as const) {
      const command = create("**no**", "markdown");
      expect(await send(who, command), who).toMatchObject([noPermission]);
      expect(stored(command.payload.commentId)).toBeUndefined();
    }
    const own = create("**yes**", "markdown", item);
    expect(await send("Greta", own)).toMatchObject([applied]);
    const theirs = create("**mine**", "markdown");
    await send("Alice", theirs);
    // Not the writer's own: what it says does not change, whoever asks.
    for (const who of ["Boris", "Victor", "Olga", "Greta"] as const)
      expect(await send(who, edit("comment.edit", { id: theirs.payload.commentId, body: "x", format: "plain" })), who).not.toMatchObject([applied]);
    expect(stored(theirs.payload.commentId)).toEqual({ body: "**mine**", format: "markdown" });
  });

  it("names the browser's people for whoever may comment on the page, and for nobody else", async () => {
    const people = async (who: Name, pageId: string) => {
      const res = await new Client(app).request("GET", `${prefix}/comments/people?pageId=${pageId}`, undefined, bearer(devices[who].access_token));
      return res.statusCode === 200 ? (res.json().users as { id: string; name: string }[]) : [res.statusCode, res.json().error];
    };
    const picker = async (who: Name) => ok(await browsers[who].get("/api/users")).users.map(({ id, name }: { id: string; name: string }) => ({ id, name }));
    const sorted = (entries: { id: string }[]) => [...entries].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const [who, on] of [["Boris", page], ["Alice", page], ["Greta", item]] as const) {
      const all = await people(who, on);
      expect(all, who).toEqual(sorted(await picker(who)));
      for (const entry of all) expect(Object.keys(entry as object)).toEqual(["id", "name"]);
    }
    expect(await people("Victor", page)).toEqual([403, "forbidden"]);
    // A page one may not read is as one that isn't there.
    const missing = await people("Olga", randomUUID());
    expect(missing).toEqual([404, "not_found"]);
    expect(await people("Olga", page)).toEqual(missing);
    expect(await people("Greta", page)).toEqual(missing);

    // Lost a moment ago, or in the Trash.
    const gone = await browsers.Boris.createPage(team, "Gone");
    expect(await people("Alice", gone)).toHaveLength((await people("Alice", page)).length);
    ok(await browsers.Boris.delete(`/api/pages/${gone}`));
    expect(await people("Alice", gone)).toEqual(missing);
    ok(await browsers.Boris.delete(`/api/pages/${item}/shares/${await browsers.Greta.id()}`));
    expect(await people("Greta", item)).toEqual(missing);
    ok(await browsers.Boris.put(`/api/pages/${item}/shares`, { userId: await browsers.Greta.id(), role: "commenter" }));
  });

  it("knows no other formats", async () => {
    const command = create("<b>x</b>");
    const res = await post("Alice", { ...command, payload: { ...command.payload, format: "html" } } as never);
    expect(res.statusCode).toBe(400);
  });
});
