import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { NewTrackerInput } from "@nibloft/shared/tracker-setup";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkChildPage } from "../src/collab.js";
import { pages } from "../src/db/schema.js";
import { idIn } from "../src/tracker-setup.js";
import {
  anna,
  app,
  begin,
  breakStep,
  contentsOf,
  database,
  FEATURE,
  goOn,
  newSpace,
  notFound,
  ok,
  person,
  prepare,
  setUp,
  space,
  trackerList,
  waiting,
  WEB,
} from "./tracker-setup-fixture.js";

// A setup that is interrupted goes on where it was, after any step, and makes nothing twice.

beforeEach(prepare);
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// As slow as a text that people have open: time enough for a second request to come by.
vi.mock("../src/collab.js", async (original) => {
  const real = await original<typeof import("../src/collab.js")>();
  return { ...real, linkChildPage: vi.fn(async (...given: Parameters<typeof real.linkChildPage>) => (await setTimeout(20), real.linkChildPage(...given))) };
});

describe("stopped and continued", () => {
  const ALL: NewTrackerInput = { ...WEB, roadmap: true };

  it("after any step, nothing is missing and nothing is there twice", async () => {
    const parent = async (into: string) => ok(await anna.post("/api/pages", { workspaceId: into, title: "Team" })).page.id as string;
    const { steps } = await setUp({ ...ALL, parentId: await parent(space) });
    const names = steps.map(({ name }) => name);
    const whole = contentsOf(space);
    expect(whole).toContain("WEB-1");
    for (const step of names.filter((name) => name !== "sharing")) {
      const into = await newSpace();
      const repair = breakStep(step);
      const stopped = await setUp({ ...ALL, parentId: await parent(into) }, { into });
      expect([stopped.state, stopped.failed?.step, stopped.offers], step).toEqual(["stopped", step, []]);
      expect(stopped.steps.filter(({ state }) => state === "done")).toHaveLength(names.indexOf(step));
      expect(await waiting(into), step).toEqual([stopped]);
      repair();
      const setup = await goOn(stopped.id);
      expect([setup.state, setup.failed], step).toEqual(["finished", undefined]);
      expect(await waiting(into), step).toEqual([]);
      expect(contentsOf(into), step).toBe(whole);
      // Once more changes nothing.
      await goOn(stopped.id);
      expect(contentsOf(into), step).toBe(whole);
    }
  }, 120_000);

  it("started twice with one id, or continued twice at once, it is one setup", async () => {
    const id = randomUUID();
    const [first, second] = await Promise.all([setUp(WEB, { id }), setUp(WEB, { id })]);
    expect(second.trackerId).toBe(first.trackerId);
    expect(await trackerList()).toHaveLength(1);
    const repair = breakStep("layouts");
    const parentId = await anna.createPage(space, "Teams");
    vi.mocked(linkChildPage).mockClear();
    const stopped = await setUp({ name: "Ops", project: { name: "Ops", key: "OPS" }, parentId });
    repair();
    const both = await Promise.all([goOn(stopped.id), goOn(stopped.id)]);
    expect(both.map(({ state }) => state)).toEqual(["finished", "finished"]);
    expect(await trackerList()).toHaveLength(2);
    // The second waited: also what happens outside a transaction was done by the first alone.
    expect(vi.mocked(linkChildPage)).toHaveBeenCalledTimes(1);
  });

  it("says what is wrong when something it made was deleted, and goes on when that is back", async () => {
    const repair = breakStep("views");
    const stopped = await setUp();
    expect(stopped.failed!.message).toContain("error on the server");
    repair();
    ok(await anna.delete(`/api/pages/${stopped.opens}`));
    expect((await goOn(stopped.id)).failed).toMatchObject({
      step: "views",
      message: expect.stringMatching(/“Work items” is missing.*everything it has made so far stays/),
    });
    ok(await anna.post(`/api/pages/${stopped.opens}/restore`));
    expect((await goOn(stopped.id)).state).toBe("finished");
  });

  it("writes no link into a page that the tracker was moved away from, nor into one that they can't read", async () => {
    const dora = await person("Dora");
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await dora.id(), role: "owner" }));
    const textOf = (id: string) =>
      JSON.stringify(
        app.db
          .select({ id: pages.id, json: pages.contentJson })
          .from(pages)
          .all()
          .find((page) => page.id === id)!.json,
      ) ?? "";
    for (const elsewhere of [false, true]) {
      const parentId = await anna.createPage(space, "Teams");
      const repair = breakStep("views");
      const stopped = await setUp({ ...WEB, parentId });
      repair();
      const root = idIn(stopped.id, "page");
      ok(await anna.post(`/api/pages/${root}/move`, { parentId: null }));
      // Into a space that Dora has nothing of.
      if (elsewhere) ok(await anna.post(`/api/pages/${parentId}/move`, { workspaceId: await newSpace(), parentId: null }));
      expect((await goOn(stopped.id, dora)).state).toBe("finished");
      expect(textOf(parentId)).not.toContain(root);
    }
  });

  it("writes no link into a page that went to another space with the tracker, where they may not edit it", async () => {
    const dora = await person("Dora");
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await dora.id(), role: "owner" }));
    const parentId = await anna.createPage(space, "Teams");
    const repair = breakStep("place");
    const stopped = await setUp({ ...WEB, parentId });
    repair();
    const other = await newSpace();
    ok(await anna.post(`/api/pages/${parentId}/move`, { workspaceId: other, parentId: null }));
    for (const role of [null, "viewer"]) {
      if (role) ok(await anna.put(`/api/workspaces/${other}/members`, { userId: await dora.id(), role }));
      vi.mocked(linkChildPage).mockClear();
      await goOn(stopped.id, dora);
      expect(linkChildPage, String(role)).not.toHaveBeenCalled();
      app.db.run(sql.raw(`UPDATE tracker_setups SET steps = '${JSON.stringify(stopped.steps)}'`));
    }
  });

  it("asks again whether they are an owner before it writes into another page", async () => {
    const dora = await person("Dora");
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await dora.id(), role: "owner" }));
    const parentId = await anna.createPage(space, "Teams");
    // Right after the step before: still an editor, who may change the page but not set up a tracker.
    app.db.run(
      sql.raw(`CREATE TEMP TRIGGER no_owner AFTER UPDATE OF steps ON tracker_setups
        WHEN (SELECT json_extract(value, '$.state') FROM json_each(NEW.steps) WHERE json_extract(value, '$.name') = 'examples') = 'done'
        BEGIN UPDATE workspace_members SET role = 'editor' WHERE user_id = '${await dora.id()}'; END`),
    );
    vi.mocked(linkChildPage).mockClear();
    notFound(await begin({ ...WEB, parentId }, { client: dora }));
    app.db.run(sql.raw("DROP TRIGGER no_owner"));
    expect(linkChildPage).not.toHaveBeenCalled();
    const [left] = await waiting();
    expect([left!.state, left!.failed]).toEqual(["stopped", undefined]);
    expect((await goOn(left!.id)).state).toBe("finished");
    expect(linkChildPage).toHaveBeenCalledTimes(1);
  });

  it("is forgotten on request, and what it made stays", async () => {
    const repair = breakStep("views");
    const stopped = await setUp();
    repair();
    ok(await anna.delete(`${FEATURE}/setups/${stopped.id}`));
    expect(await waiting()).toEqual([]);
    notFound(await anna.post(`${FEATURE}/setups/${stopped.id}/continue`));
    expect((await database(stopped.opens)).properties.length).toBeGreaterThan(10);
  });
});
