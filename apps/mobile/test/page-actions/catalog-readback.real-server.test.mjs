import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { CATALOG_DIGEST_INTERVAL_MS } from "../../../server/src/mobile/changes/writes.ts";
import { catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { SidebarEdits } from "../../src/sidebar/edits";
import { indexCatalog } from "../../src/sidebar/model";
import { fixture } from "./real-server-fixture.mjs";

vi.mock("node:timers/promises", { spy: true });

const api = (id) => "/api/pages/" + id;
afterEach(() => {
  vi.restoreAllMocks();
});

const title = async (engine, id) => indexCatalog(await engine.readPageTree()).pages.get(id)?.title;

it("keeps two iPad renames visible after their individual syncs in the same window", async () => {
  const { owner, space, open } = await fixture();
  const first = await owner.createPage(space, "Original");
  const second = await owner.createPage(space, "Other");
  const client = await open();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const edits = new SidebarEdits(client.engine);

  for (const [id, name] of [
    [first, "First"],
    [second, "Second"],
  ]) {
    const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
    expect(await edits.rename(page, name, true)).toBe("queued");
    expect(await client.engine.sync()).toEqual({ phase: "idle" });
    expect(await title(client.engine, id)).toBe(name);
    expect(ok(await owner.get(api(id))).page.title).toBe(name);
  }
  expect(await client.engine.readNotSent()).toEqual([]);
});

it("keeps an iPad-created page after one sync even when a browser edit opened the window", async () => {
  const { owner, space, open } = await fixture();
  const browserPage = await owner.createPage(space, "Browser page");
  const client = await open();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  ok(await owner.patch(api(browserPage), { title: "Browser edit" }));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, browserPage)).toBe("Browser edit");

  const id = randomUUID();
  const edits = new SidebarEdits(client.engine);
  await edits.create({ id, workspaceId: space, title: "Made on iPad", parentId: null, linkInParent: false });
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, id)).toBe("Made on iPad");
  expect(ok(await owner.get(api(id))).page.title).toBe("Made on iPad");
});

it("applies a browser rename on the first poll at the two-second boundary", async () => {
  const { owner, space, open } = await fixture();
  const first = await owner.createPage(space, "Original");
  const second = await owner.createPage(space, "Other");
  const client = await open();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  ok(await owner.patch(api(first), { title: "First rename" }));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, first)).toBe("First rename");

  ok(await owner.patch(api(second), { title: "Second rename" }));
  clock.mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS - 1);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, second)).toBe("Other");
  clock.mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, second)).toBe("Second rename");
});

it("keeps four iPad renames visible when each is synced inside one window", async () => {
  const { owner, space, open } = await fixture();
  const ids = [];
  for (let n = 0; n < 4; n++) ids.push(await owner.createPage(space, "Page " + n));
  const client = await open();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const edits = new SidebarEdits(client.engine);
  delay.mockClear();
  for (const [n, id] of ids.entries()) {
    const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
    expect(await edits.rename(page, "Renamed " + n, true)).toBe("queued");
    expect(await client.engine.sync()).toEqual({ phase: "idle" });
    expect(await title(client.engine, id)).toBe("Renamed " + n);
    // One ordinary evaluation, one extra, then the third readback waits.
    expect(delay.mock.calls.filter(([ms]) => ms === CATALOG_DIGEST_INTERVAL_MS)).toHaveLength(n < 2 ? 0 : 1);
  }
}, 60_000);

it("keeps an iPad rename visible when another account is evaluated before the baseline request", async () => {
  const { app, owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Original");
  const member = await catalogMember(app, owner, "Other");
  const memberSpace = await catalogSpace(member, "Theirs");
  const memberPage = await member.createPage(memberSpace, "Theirs 0");
  const mine = await open();
  const theirs = await open(member, true);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const transport = mine.engine.services.transport;
  const changes = transport.changes;
  let interpose = true;
  // An unrelated evaluation between the two requests should leave our frames available.
  delay.mockClear();
  transport.changes = async (body, session) => {
    if (body.baseline && interpose) {
      interpose = false;
      ok(await member.patch(api(memberPage), { title: "Theirs 1" }));
      expect(await theirs.engine.sync()).toEqual({ phase: "idle" });
      expect(await title(theirs.engine, memberPage)).toBe("Theirs 1");
    }
    return changes(body, session);
  };
  const page = indexCatalog(await mine.engine.readPageTree()).pages.get(id);
  expect(await new SidebarEdits(mine.engine).rename(page, "Mine", true)).toBe("queued");
  expect(await mine.engine.sync()).toEqual({ phase: "idle" });
  expect(interpose).toBe(false);
  expect(delay.mock.calls.some(([ms]) => ms === CATALOG_DIGEST_INTERVAL_MS)).toBe(false);
  expect(ok(await owner.get(api(id))).page.title).toBe("Mine");
  expect(await mine.engine.readNotSent()).toEqual([]);
  expect(await title(mine.engine, id)).toBe("Mine");
}, 60_000);

it.each(["rename", "move"])("keeps the iPad %s draft for review after a lost reply and a browser edit", async (action) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Original");
  const first = await owner.createPage(space, "First destination");
  const last = await owner.createPage(space, "Last destination");
  const client = await open();
  client.advance(120_000);
  const edit = async (title, parentId) => {
    const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
    const edits = new SidebarEdits(client.engine);
    expect(await (action === "rename" ? edits.rename(page, title, false) : edits.move(page, { workspaceId: space, parentId }, false))).toBe("queued");
  };
  await edit("First", first);
  client.loseNextReply();
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await edit("Draft", last);
  if (action === "rename") ok(await owner.patch(api(id), { title: "Browser" }));
  else ok(await owner.post(api(id) + "/move", { parentId: null }));
  await client.reopen();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(api(id))).page).toMatchObject(action === "rename" ? { title: "Browser" } : { parentId: null });
  expect(await client.engine.readNotSent()).toMatchObject([
    { reason: "conflicted", command: { type: "page." + action, payload: action === "rename" ? { title: "Draft" } : { parentId: last } } },
  ]);
});

it("removes a revoked page on the first sync inside the window before a reminder read", async () => {
  const { app, owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Shared");
  const reader = await catalogMember(app, owner, "Reader");
  const userId = await reader.id();
  ok(await owner.put(api(id) + "/shares", { userId, role: "viewer" }));
  const client = await open(reader);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  ok(await owner.patch(api(id), { title: "Window open" }));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, id)).toBe("Window open");
  ok(await owner.delete(api(id) + "/shares/" + userId));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await title(client.engine, id)).toBeUndefined();
}, 30_000);
