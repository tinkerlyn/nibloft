import { createHash, randomBytes } from "node:crypto";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type { DatabaseProperty } from "@nibloft/shared";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import type { FastifyInstance, FastifyRequest, LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { setAccessColumn, showEarlierHistory } from "../src/access-columns.js";
import { DEVICE_COLLAB_PATH } from "../src/mobile/collab-access.js";
import { Client, makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";

/**
 * What the open windows of somebody with one project are told, and what becomes of the text they are typing when an item
 * leaves it. A message holds no more than the id of the database: that it comes at all tells that something happened. So
 * every change here is made once to something they see and once to something they don't.
 */

let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;

const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBeLessThan(300);
  return answer.json();
};
const accounts = ["G", "E", "V", "H", "S", "T", "O"] as const;
/** With project A, in every way there is. */
const ofA = ["G", "E", "V", "H"] as const;
const sqlite = () => app.db.$client;

const start = async () => {
  usePartialDatabases();
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
};
const stop = async () => {
  usePartialDatabases(false);
  await app.close();
};
beforeEach(() => usePartialDatabases());

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

const owner = () => tracker.client.O;
const item = async (title: string, project: string | null, client = owner()) =>
  ok(await client.post(`/api/databases/${tracker.page.items}/rows`, { title, values: project ? { [tracker.column.project]: [project] } : {} })).row
    .id as string;
const change = async (id: string, body: Json, client = owner(), headers?: Record<string, string>) =>
  void ok(await client.request("PATCH", `/api/databases/${tracker.page.items}/rows/${id}`, body, headers));
const move = (id: string, project: string | null, client = owner()) => change(id, { values: { [tracker.column.project]: project ? [project] : [] } }, client);
const follow = (on: boolean) => app.db.transaction((tx) => setAccessColumn(tx, tracker.ids.O, tracker.page.items, on ? tracker.column.project : null));
const settings = async () => ok(await owner().get(`/api/databases/${tracker.page.items}/properties`)).properties as DatabaseProperty[];

describe("live events", () => {
  beforeAll(start, 60_000);
  afterAll(stop);

  /** Opens a window for everybody, does something, and gives what each was told: "database items", "access"… */
  async function heard(run: () => unknown): Promise<Record<Account, string[]>> {
    const windows = accounts.map((account) => [account, tracker.stream(account)] as const);
    const names = new Map(Object.entries(tracker.page).map(([name, id]) => [id, name]));
    try {
      await run();
      return Object.fromEntries(
        windows.map(([account, window]) => {
          const got = window.heard();
          if (account !== "O" && account !== "T") withoutTrace(tracker, got.join(""), `told ${account}`);
          const said = got.map((frame) => {
            const { type, pageId, workspaceId } = JSON.parse(frame.slice("data: ".length)) as Json;
            return [type, pageId && (names.get(pageId) ?? pageId), workspaceId && "space"].filter(Boolean).join(" ");
          });
          return [account, said.sort()];
        }),
      ) as Record<Account, string[]>;
    } finally {
      for (const [, window] of windows) window.connection.disconnect();
    }
  }
  const nobody = { G: [], E: [], V: [], H: [], S: [] };
  const everybody = (...told: string[]) => ({ ...Object.fromEntries(ofA.map((account) => [account, told])), S: [] });
  /** Told to nobody with a part, though something did happen: the owner heard. */
  async function hidden(run: () => unknown, ...ownerHears: string[]) {
    const { T: _, O, ...others } = await heard(run);
    expect(others).toEqual(nobody);
    expect(O).toEqual(expect.arrayContaining(ownerHears.length ? ownerHears : ["database items"]));
  }

  /** Has the layout hide a column wherever it hides the one of project B, or not any more. */
  const limit = (id: string, to: "add" | "remove") => {
    const { page, column } = tracker;
    const document = JSON.parse(
      sqlite().prepare("SELECT document FROM database_presentations WHERE database_id = ?").pluck().get(page.items) as string,
    ) as PresentationDocument;
    const { [id]: _, ...rest } = document.properties ?? {};
    const properties = to === "add" ? { ...rest, [id]: rest[column.ofB]! } : rest;
    sqlite()
      .prepare("UPDATE database_presentations SET document = ?, version = version + 1 WHERE database_id = ?")
      .run(JSON.stringify({ ...document, properties }), page.items);
  };

  describe(line("Live updates"), () => {
    it("tell of an item of the project, whatever changes it, and of no other", async () => {
      const { page, column } = tracker;
      for (const id of [page.plain, page.inA, page.moved]) {
        const told = await heard(() => change(id, { values: { [column.estimate]: 11 } }));
        expect(told).toMatchObject({ ...everybody("database items"), T: ["database items"], O: ["database items"] });
      }
      for (const id of [page.inB, page.none, page.two]) await hidden(() => change(id, { title: `${SECRET} again`, values: { [column.estimate]: 11 } }));
      // Written without a request: by an import, an automation, an iPad.
      const write = (id: string) => sqlite().prepare("UPDATE pages SET title = title || '.' WHERE id = ?").run(id);
      expect(await heard(() => write(page.plain))).toMatchObject(everybody("database items"));
      await hidden(() => write(page.inB));
    });

    it("tell of one that is made, put in the trash, taken out of it and deleted, in the project alone", async () => {
      const { page } = tracker;
      let id = "";
      for (const [project, there] of [
        [page.a, true],
        [page.b, false],
        [null, false],
      ] as const) {
        const steps = [
          async () => (id = await item(there ? "New item" : `${SECRET} new item`, project)),
          async () => ok(await owner().delete(`/api/pages/${id}`)),
          async () => ok(await owner().post(`/api/pages/${id}/restore`)),
          // Live, at once: as the deletion of a space or an old automation does it.
          () => sqlite().prepare("DELETE FROM pages WHERE id = ?").run(id),
        ];
        for (const step of steps) {
          // Deleted for good, it is theirs no more, like one that is moved away.
          if (there) expect(await heard(step), String(step)).toMatchObject(everybody(step === steps[3] ? "access" : "database items"));
          else await hidden(step);
        }
      }
      // In the trash, it is there for nobody.
      const trashed = await item("Gone", page.a);
      ok(await owner().delete(`/api/pages/${trashed}`));
      app.liveEvents.flush();
      expect(await heard(() => sqlite().prepare("UPDATE pages SET title = 'Gone, and renamed' WHERE id = ?").run(trashed))).toMatchObject(nobody);
      expect(await heard(() => sqlite().prepare("DELETE FROM pages WHERE id = ?").run(trashed))).toMatchObject(nobody);
      // Copies get their cells after they were made.
      expect(await heard(async () => ok(await owner().post(`/api/databases/${page.items}/rows/${page.plain}/duplicate`)))).toMatchObject(
        everybody("database items"),
      );
      await hidden(async () => ok(await owner().post(`/api/databases/${page.items}/rows/${page.inB}/duplicate`)));
    });

    it("tell those an item is moved away from, and those it is moved to, that their access changed", async () => {
      const { page } = tracker;
      const id = await item("On its way", page.b);
      expect(await heard(() => move(id, page.a))).toMatchObject({ ...everybody("access"), T: ["database items", "database projects"] });
      expect(await heard(() => move(id, page.b))).toMatchObject({ ...everybody("access"), T: ["database items", "database projects"] });
      await hidden(() => move(id, page.unshared));
      await hidden(() => move(id, null));
      expect(await heard(() => move(id, page.empty))).toMatchObject({ G: ["access"], E: ["access"], V: ["access"], H: [], S: [] });
      // Both are theirs: it only changed. H has one of them.
      expect(await heard(() => move(id, page.a))).toMatchObject({ G: ["database items"], E: ["database items"], V: ["database items"], H: ["access"], S: [] });
      // There and back before anybody was told: nothing changed.
      expect(await heard(async () => (await move(id, page.b), await move(id, page.a)))).toMatchObject(nobody);
      // Out of the database, or into it.
      sqlite().prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(page.notes, id);
      const back = await heard(() => sqlite().prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(page.items, id));
      expect(back).toMatchObject(everybody("access"));
      expect(await heard(() => sqlite().prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(page.notes, id))).toMatchObject(everybody("access"));
    });

    it("tell of an item shared by itself too, wherever it goes", async () => {
      const { page } = tracker;
      const id = await item("Shared with E", page.b);
      tracker.share("E", id, "viewer");
      app.liveEvents.flush();
      const alone = { ...nobody, E: ["database items"] };
      expect(await heard(() => change(id, { title: "Shared with E, renamed" }))).toMatchObject(alone);
      // It stays theirs, also when it comes to their project and leaves it.
      expect(await heard(() => move(id, page.a))).toMatchObject({ ...everybody("access"), E: ["database items"] });
      expect(await heard(() => move(id, page.b))).toMatchObject({ ...everybody("access"), E: ["database items"] });
      tracker.unshare("E", id);
      app.liveEvents.flush();
      await hidden(() => change(id, { title: `${SECRET} now` }));
    });

    it("don't tell that something hidden links to an item they see, or made room beside it", async () => {
      const { page, column } = tracker;
      const link = (id: string, key: "blocks" | "blockedBy" | "children", to: string[]) => () => change(id, { values: { [column[key]]: to } });
      // The other end is a cell of theirs: it names something else now, and shows the same.
      const id = await item(`${SECRET} linking`, page.b);
      const linked = await item("Linked", page.a);
      app.liveEvents.flush();
      await hidden(link(id, "blocks", [linked]));
      expect(sqlite().prepare("SELECT props FROM pages WHERE id = ?").pluck().get(linked)).toContain(id);
      await hidden(link(id, "blocks", []));
      await hidden(link(id, "children", [linked]));
      await hidden(async () => ok(await owner().delete(`/api/pages/${id}`)));
      const seen = await item("Linking", page.a);
      expect(await heard(link(seen, "blocks", [page.plain]))).toMatchObject(everybody("database items"));
      expect(await heard(link(seen, "blocks", []))).toMatchObject(everybody("database items"));

      const place = (positions: Record<string, number>) => () => {
        for (const [row, position] of Object.entries(positions)) sqlite().prepare("UPDATE pages SET position = ? WHERE id = ?").run(position, row);
      };
      place({ [seen]: 9_000, [page.plain]: 9_100, [page.inB]: 9_050 })();
      app.liveEvents.flush();
      await hidden(place({ [page.inB]: 9_001, [seen]: 8_000 }));
      expect(await heard(place({ [seen]: 9_200 }))).toMatchObject(everybody("database items"));
    });

    it("name the edits of a window to whoever made them, and only if they made all that this person is told of", async () => {
      const { page, column, ids } = tracker;
      const edit = "edit-of-my-window";
      const frames = async (run: () => Promise<unknown>) => {
        const windows = (["E", "V"] as const).map((account) => tracker.stream(account));
        await run();
        return windows.map((window) => {
          const told = window.heard().map((frame) => JSON.parse(frame.slice(6)) as Json);
          window.connection.disconnect();
          return told;
        });
      };
      // The answer to an edit says all that it did only in a database without rollups: this one stands for that.
      const mine = async () => {
        const request = { headers: { "x-nibloft-edit": edit }, user: { id: ids.E } } as unknown as FastifyRequest;
        const write = sqlite().prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', ?) WHERE id = ?");
        app.liveEvents.answeredTo(request, page.items, () => write.run(column.estimate, Math.random(), page.plain));
      };
      const plain = { type: "database", pageId: page.items };
      expect(await frames(mine)).toEqual([[{ ...plain, edits: [edit] }], [plain]]);
      // What somebody else changed meanwhile, where E can't see it, is not told by the edits missing.
      expect(await frames(async () => (await mine(), await change(page.inB, { values: { [column.estimate]: 1 } })))).toEqual([
        [{ ...plain, edits: [edit] }],
        [plain],
      ]);
      expect(await frames(async () => (await mine(), await change(page.inA, { values: { [column.estimate]: 1 } })))).toEqual([[plain], [plain]]);
      const rename = async () => ok(await owner().patch(`/api/databases/${page.items}/properties/${column.estimate}`, { name: `Estimate ${Math.random()}` }));
      expect(await frames(async () => (await mine(), await rename()))).toEqual([[plain], [plain]]);
    });

    it("tell of the columns they are sent, and of nothing hidden in them", async () => {
      const { page, column } = tracker;
      const at = `/api/databases/${page.items}/properties`;
      // It came from B with an option that is only for B. Without it, none of their items has one.
      await change(page.moved, { values: { [column.area]: null } });
      const rename = (id: string, name: string) => async () => void ok(await owner().patch(`${at}/${id}`, { name }));
      const configure = (id: string, to: (config: Json) => Json) => async () => {
        const { config } = (await settings()).find((one) => one.id === id)!;
        sqlite()
          .prepare("UPDATE database_properties SET config = ? WHERE id = ?")
          .run(JSON.stringify(to(config)), id);
      };
      const option = (id: string, to: Json | null) =>
        configure(column.area, (config) => ({
          ...config,
          options: config.options.flatMap((one: Json) => (one.id !== id ? [one] : to ? [{ ...one, ...to }] : [])),
        }));

      expect(await heard(rename(column.lead, "Leader"))).toMatchObject(everybody("database items"));
      // One that no item of theirs has is only sent to those who may choose it.
      expect(await heard(option("everywhere", { color: "red" }))).toMatchObject({ G: [], E: ["database items"], V: [], H: ["database items"] });
      expect(await heard(option("used", { color: "red" }))).toMatchObject(everybody("database items"));
      await hidden(rename(column.ofB, `${SECRET} column, renamed`));
      await hidden(option("of-b", { name: `${SECRET} option, renamed` }));
      // How the numbers of the other projects begin.
      await hidden(configure(column.id, (config) => ({ ...config, numberBy: { ...config.numberBy, prefix: `${SECRET}Q` } })));
      // The place of a hidden column among the others.
      await hidden(() => sqlite().prepare("UPDATE database_properties SET position = position + 1000 WHERE id = ?").run(column.ofB));
      // A formula's text isn't sent. What it makes of their items is.
      expect(await heard(configure(column.text, (config) => ({ ...config, expression: `"x" + (${config.expression})` })))).toMatchObject(
        everybody("database items"),
      );
      // One that comes, and goes.
      let made = "";
      const add = async () => (made = ok(await owner().post(at, { name: "Extra", type: "text", config: {} })).property.id);
      expect(await heard(add)).toMatchObject(everybody("database items"));
      expect(await heard(async () => ok(await owner().delete(`${at}/${made}`)))).toMatchObject(everybody("database items"));
    });

    it("tell of a changed column that they aren't sent when a result they are sent is made from it", async () => {
      const { page } = tracker;
      const at = `/api/databases/${page.items}`;
      const hiddenNumber = ok(await owner().post(`${at}/properties`, { name: "Rate", type: "number", config: {} })).property.id as string;
      const cost = ok(await owner().post(`${at}/properties`, { name: "Cost", type: "formula", config: { expression: `prop("Rate") * 2` } })).property
        .id as string;
      // The layout hides the column from them: the layout they get hasn't changed, their columns have.
      expect(await heard(() => limit(hiddenNumber, "add"))).toMatchObject(everybody("database items"));
      const turn = () => sqlite().prepare("UPDATE database_properties SET type = 'text' WHERE id = ?").run(hiddenNumber);
      expect(await heard(turn)).toMatchObject(everybody("database items"));
      ok(await owner().delete(`${at}/properties/${cost}`));
      await hidden(async () => ok(await owner().patch(`${at}/properties/${hiddenNumber}`, { name: `${SECRET} rate` })));
      limit(hiddenNumber, "remove");
      ok(await owner().delete(`${at}/properties/${hiddenNumber}`));
      app.liveEvents.flush();
    });

    it("tell of the layout of the items' pages, as far as they are sent it", async () => {
      const { page } = tracker;
      const arrange = (to: (document: PresentationDocument) => void) => async () => {
        const stored = ok(await owner().get(`/api/databases/${page.items}/presentation`));
        const document = structuredClone(stored.document) as PresentationDocument;
        to(document);
        ok(await owner().put(`/api/databases/${page.items}/presentation`, { baseVersion: stored.version, document }));
      };
      const general = (document: PresentationDocument) => document.layouts.find(({ id }) => id === "general")!;
      const told = await heard(arrange((document) => void (general(document).tabs[0]!.name = "First")));
      expect(told).toMatchObject({
        G: ["presentation items"],
        E: ["presentation items"],
        V: ["presentation items"],
        H: ["presentation items"],
        S: ["presentation alone"],
      });
      await hidden(
        arrange((document) => void (document.layouts[0]!.name = `${SECRET} layout, renamed`)),
        "presentation items",
      );
      await hidden(
        arrange((document) => void (general(document).tabs[1]!.name = `${SECRET} tab, renamed`)),
        "presentation items",
      );
    });

    it("tell of the views on a page they can open, and of no other view", async () => {
      const { page, column } = tracker;
      const at = `/api/databases/${page.items}/views`;
      const add = async (pageId: string, name: string, config: Json = {}) =>
        ok(await owner().post(at, { name, type: "table", config, owner: { pageId, blockId: "section" } })).view.id as string;
      const steps = (pageId: string, name: string, config?: Json) => {
        let id = "";
        return [
          async () => (id = await add(pageId, name, config)),
          async () => ok(await owner().patch(`${at}/${id}`, { name: `${name}, renamed` })),
          () => sqlite().prepare("DELETE FROM database_views WHERE id = ?").run(id),
        ];
      };
      for (const step of steps(page.a, "On the project")) expect(await heard(step)).toMatchObject(everybody("database items"));
      for (const step of steps(page.b, `${SECRET} view`)) await hidden(step, expect.stringMatching(/^database/) as unknown as string);
      // One on their page that names something hidden: they aren't told that there is one.
      const naming = { filters: [{ propertyId: column.project, operator: "contains", rowIds: [page.b] }] };
      const beside = await add(page.a, "Beside it");
      for (const step of steps(page.a, `${SECRET} view`, naming)) await hidden(step, expect.stringMatching(/^database/) as unknown as string);
      sqlite().prepare("DELETE FROM database_views WHERE id = ?").run(beside);
      // Those of the database itself.
      const own = (ok(await owner().get(`/api/databases/${page.items}`)).database as Json).views[0].id;
      await hidden(async () => ok(await owner().patch(`${at}/${own}`, { name: `${SECRET} own view` })));
    });

    it("tell of the title, the lock, the project's name and the template", async () => {
      const { page } = tracker;
      const patch = (id: string, body: Json) => async () => void ok(await owner().patch(`/api/pages/${id}`, body));
      expect(await heard(patch(page.items, { title: "All items" }))).toMatchObject(everybody("database items"));
      expect(await heard(patch(page.items, { locked: true }))).toMatchObject(everybody("database items"));
      expect(await heard(patch(page.items, { locked: false }))).toMatchObject(everybody("database items"));
      expect(await heard(patch(page.a, { title: "Project A, renamed" }))).toMatchObject(everybody("database items"));
      await hidden(patch(page.b, { title: `${SECRET} project B, renamed` }), "database projects");
      // Its other cells are in the items only as far as a rollup there reads them.
      const { column } = tracker;
      const at = `/api/databases/${page.projects}`;
      const budget = ok(await owner().post(`${at}/properties`, { name: "Budget", type: "number", config: {} })).property.id as string;
      const spend = (id: string, value: number) => async () => void ok(await owner().patch(`${at}/rows/${id}`, { values: { [budget]: value } }));
      await hidden(spend(page.a, 1), "database projects");
      const rollup = { relationPropertyId: column.project, targetPropertyId: budget, rollupFunction: "sum" };
      const sum = ok(await owner().post(`/api/databases/${page.items}/properties`, { name: "Budget of it", type: "rollup", config: rollup })).property
        .id as string;
      app.liveEvents.flush();
      expect(await heard(spend(page.a, 2))).toMatchObject(everybody("database items"));
      await hidden(spend(page.b, 3), "database projects");
      // Nor where they aren't sent the rollup.
      limit(sum, "add");
      app.liveEvents.flush();
      await hidden(spend(page.a, 4), "database projects");
      limit(sum, "remove");
      ok(await owner().delete(`/api/databases/${page.items}/properties/${sum}`));
      app.liveEvents.flush();
      const template = (id: string | null) => async () => void ok(await owner().put(`/api/databases/${page.items}/default-template`, { templateId: id }));
      expect(await heard(template(page.template))).toMatchObject(everybody("database items"));
      const other = ok(await owner().post(`/api/databases/${page.items}/templates`, {})).template.id as string;
      expect(await heard(template(null))).toMatchObject(everybody("database items"));
      await hidden(template(other));
    });

    it("say that access changed when a project, or the tracker, goes to the trash and comes back", async () => {
      const { page, workspaceId } = tracker;
      const trash = (id: string) => async () => void ok(await owner().delete(`/api/pages/${id}`));
      const restore = (id: string) => async () => void ok(await owner().post(`/api/pages/${id}/restore`));
      // H has no share of the empty one.
      for (const step of [trash(page.empty), restore(page.empty)])
        expect(await heard(step)).toMatchObject({ G: ["access"], E: ["access"], V: ["access"], H: [], S: [] });
      for (const step of [trash(page.a), restore(page.a)])
        expect(await heard(step)).toMatchObject({ ...everybody("access"), T: ["access", "database projects"] });
      for (const step of [trash(page.b), restore(page.b)]) await hidden(step, "database projects");
      const above = await owner().createPage(workspaceId, `${SECRET} folder`);
      sqlite().prepare("UPDATE pages SET parent_id = ? WHERE id IN (?, ?)").run(above, page.items, page.projects);
      app.liveEvents.flush();
      for (const id of [page.items, page.projects, above])
        for (const step of [trash(id), restore(id)]) {
          const told = await heard(step);
          for (const account of ofA) expect(told[account], id).toContain("access");
        }
      // Put away twice: the second time, they had nothing any more.
      await trash(page.items)();
      const told = await heard(trash(above));
      // The page of the project is gone too now, and that is all.
      for (const account of ofA) expect(told[account]).toEqual(["pages space"]);
      await restore(above)();
      await restore(page.items)();
      // Nor is a project's own trip there told while all of them are there.
      await trash(page.projects)();
      app.liveEvents.flush();
      for (const at of [1, null])
        expect(await heard(() => sqlite().prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(at, page.a))).toMatchObject(nobody);
      await restore(page.projects)();
      // What changes meanwhile, in an item that is there itself, is told to nobody.
      const { workspaceId: space } = tracker;
      const elsewhere = (ok(await owner().post("/api/workspaces", { name: `${SECRET} other space` })).workspace as Json).id as string;
      for (const [set, there, back, on] of [
        ["deleted_at", 1, null, page.items],
        ["deleted_at", 1, null, page.a],
        ["deleted_at", 1, null, page.projects],
        ["workspace_id", elsewhere, space, page.projects],
      ] as const) {
        const update = sqlite().prepare(`UPDATE pages SET ${set} = ? WHERE ? IN (id, parent_id)`);
        update.run(there, on);
        sqlite().prepare("UPDATE pages SET deleted_at = NULL WHERE id = ?").run(page.plain);
        app.liveEvents.flush();
        const write = () => sqlite().prepare("UPDATE pages SET title = title || '.' WHERE id = ?").run(page.plain);
        expect(await heard(write), `${set} of ${on}`).toMatchObject({ G: [], E: [], V: [], H: [], S: [] });
        update.run(back, on);
        app.liveEvents.flush();
      }
      // Only moved: they aren't told where it is.
      await hidden(() => sqlite().prepare("UPDATE pages SET parent_id = NULL WHERE id = ?").run(page.items), "pages space");
      sqlite().prepare("UPDATE pages SET parent_id = NULL WHERE id = ?").run(page.projects);
      app.liveEvents.flush();
    });

    it("say that access changed when it no longer follows the column, and when it does again", async () => {
      const told = { ...everybody("access"), T: ["access"], O: [] };
      expect(await heard(() => follow(false))).toMatchObject(told);
      expect(await heard(() => change(tracker.page.plain, { title: "Plain item" }))).toMatchObject(nobody);
      expect(await heard(() => follow(true))).toMatchObject(told);
      // A share: as for any page.
      expect(await heard(() => tracker.unshare("V", tracker.page.a))).toMatchObject({ ...nobody, V: ["access"] });
      expect(await heard(() => change(tracker.page.plain, { title: "Plain item" }))).toMatchObject({ G: [], V: [] });
      tracker.share("V", tracker.page.a, "viewer");
    });

    it("tell nobody of anything while access to a part is switched off", async () => {
      usePartialDatabases(false);
      expect(await heard(() => change(tracker.page.plain, { title: "Plain item." }))).toMatchObject(nobody);
      expect(await heard(() => move(tracker.page.plain, tracker.page.b))).toMatchObject(nobody);
      await move(tracker.page.plain, tracker.page.a);
      app.liveEvents.flush();
    });

    it("tell somebody of what they wrote themselves, also before the item was away", async () => {
      const { page, client } = tracker;
      const id = await item("There and back", page.a);
      const { thread } = ok(await client.G.post(`/api/pages/${id}/comments`, { body: "Mine, from before" }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await move(id, page.b);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await move(id, page.a);
      app.liveEvents.flush();
      const react = async () => ok(await owner().put(`/api/comments/${thread.comments[0].id}/reactions/thumbs_up`, {}));
      expect(await heard(react)).toMatchObject({ ...nobody, G: [`comments ${id}`, "notices"] });
    });

    it("tell of the comments they are given, and not that an earlier one changed, until its past is opened", async () => {
      const { page, client } = tracker;
      const id = await item("With a past", page.b);
      const below = await owner().createPage(tracker.workspaceId, "Below it", id);
      const { thread } = ok(await owner().post(`/api/pages/${id}/comments`, { body: `${SECRET} earlier` }));
      const old = thread.comments[0].id as string;
      const { thread: other } = ok(await owner().post(`/api/pages/${id}/comments`, { body: `${SECRET} earlier too` }));
      const { thread: under } = ok(await owner().post(`/api/pages/${below}/comments`, { body: `${SECRET} below` }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await move(id, page.a);
      app.liveEvents.flush();
      tracker.page = { ...tracker.page, noReport: id, below } as typeof tracker.page;
      const comments = everybody("comments noReport");
      const hears = "comments noReport";

      await hidden(async () => ok(await owner().patch(`/api/comments/${old}`, { body: `${SECRET} edited` })), hears);
      await hidden(async () => ok(await owner().put(`/api/comments/${old}/reactions/thumbs_up`, {})), hears);
      await hidden(async () => ok(await owner().post(`/api/comments/threads/${thread.id}/resolve`, { resolved: true })), hears);
      await hidden(async () => ok(await owner().patch(`/api/comments/${under.comments[0].id}`, { body: `${SECRET} edited` })), "comments below");
      await hidden(async () => ok(await owner().delete(`/api/comments/${other.comments[0].id}`)), hears);
      const reply = async () => ok(await owner().post(`/api/comments/threads/${thread.id}/replies`, { body: "Now" }));
      expect(await heard(reply)).toMatchObject(comments);
      // The conversation is theirs too from then on, and what was said in it before is not.
      expect(await heard(async () => ok(await owner().post(`/api/comments/threads/${thread.id}/resolve`, { resolved: true })))).toMatchObject(comments);
      await hidden(async () => ok(await owner().patch(`/api/comments/${old}`, { body: `${SECRET} edited again` })), hears);
      const said = await heard(async () => ok(await client.G.post(`/api/pages/${id}/comments`, { body: "Mine" })));
      for (const account of ofA) expect(said[account]).toContain(hears);

      // Deleted by somebody else than who wrote it, with full access.
      const ofT = async (body: string, at?: number) => {
        const { thread: made } = ok(await owner().post(`/api/pages/${id}/comments`, { body }));
        const comment = made.comments[0].id as string;
        sqlite()
          .prepare("UPDATE comments SET author_id = ?, created_at = coalesce(?, created_at) WHERE id = ?")
          .run(tracker.ids.T, at ?? null, comment);
        app.liveEvents.flush();
        return async () => ok(await owner().delete(`/api/comments/${comment}`));
      };
      await hidden(await ofT(`${SECRET} of T`, 1000), hears);
      expect(await heard(await ofT("Of T"))).toMatchObject(comments);
      const drop = (threadId: string) => () => sqlite().prepare("DELETE FROM comment_threads WHERE id = ?").run(threadId);
      const { thread: early } = ok(await owner().post(`/api/pages/${id}/comments`, { body: "To be deleted" }));
      sqlite().prepare("UPDATE comments SET created_at = 1000 WHERE thread_id = ?").run(early.id);
      app.liveEvents.flush();
      await hidden(drop(early.id), hears);
      const { thread: late } = ok(await owner().post(`/api/pages/${id}/comments`, { body: "To be deleted too" }));
      app.liveEvents.flush();
      expect(await heard(drop(late.id))).toMatchObject(comments);

      const opened = await heard(() => app.db.transaction((tx) => showEarlierHistory(tx, tracker.ids.O, page.items, id)));
      expect(opened).toMatchObject(everybody("comments below", "comments noReport"));
      expect(await heard(async () => ok(await owner().patch(`/api/comments/${old}`, { body: "Edited" })))).toMatchObject(comments);
    });
  });

  describe(line("The live update that the list of pages changed"), () => {
    it("tells of a subpage of their items, and of none anywhere else in the space", async () => {
      const { page, workspaceId } = tracker;
      const pagesOf = (told: Record<Account, string[]>) => ofA.map((account) => told[account]);
      const add = (title: string, parent?: string) => () => owner().createPage(workspaceId, title, parent);
      expect(pagesOf(await heard(add("In an item", page.plain)))).toEqual(ofA.map(() => ["pages space"]));
      expect(pagesOf(await heard(add("Below the project", page.a)))).toEqual(ofA.map(() => ["pages space"]));
      for (const parent of [page.inB, page.none, page.b, page.belowB, undefined]) await hidden(add(`${SECRET} page`, parent), "pages space");
      // Renamed, moved to where they can't see it, and there put away.
      const id = await owner().createPage(workspaceId, "Moving", page.plain);
      app.liveEvents.flush();
      expect(pagesOf(await heard(async () => ok(await owner().patch(`/api/pages/${id}`, { title: "Moving on" }))))).toEqual(ofA.map(() => ["pages space"]));
      expect(pagesOf(await heard(async () => ok(await owner().post(`/api/pages/${id}/move`, { parentId: page.inB }))))).toEqual(ofA.map(() => ["pages space"]));
      await hidden(async () => ok(await owner().delete(`/api/pages/${id}`)), "pages space");
    });

    it("comes with the item, once", async () => {
      const { page } = tracker;
      const id = await item("With a page below", page.a);
      await owner().createPage(tracker.workspaceId, "Below", id);
      app.liveEvents.flush();
      expect(await heard(() => move(id, page.b))).toMatchObject(everybody("access"));
      await hidden(() => owner().createPage(tracker.workspaceId, `${SECRET} new below`, id), "pages space");
    });
  });
});

describe(line("Editing session"), () => {
  let base = "";
  let incarnation = "";
  const open: HocuspocusProvider[] = [];
  beforeAll(async () => {
    await start();
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
    incarnation = sqlite().prepare("SELECT incarnation FROM sync_instance WHERE id = 1").pluck().get() as string;
  }, 60_000);
  afterAll(async () => {
    close();
    await stop();
  });
  afterEach(async () => {
    close();
    await expect.poll(() => app.collab.documents.size, soon).toBe(0);
  });
  const close = () => {
    for (const provider of open.splice(0)) {
      provider.destroy();
      provider.configuration.websocketProvider.destroy();
    }
  };

  const textOf = (doc: Y.Doc) => doc.getXmlFragment("default").toString();
  const write = (doc: Y.Doc, text: string) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(text)]);
    const body = doc.getXmlFragment("default");
    body.insert(body.length, [paragraph]);
  };
  const stored = (id: string) => sqlite().prepare("SELECT content_text FROM pages WHERE id = ?").pluck().get(id) as string | null;
  const soon = { timeout: 5_000, interval: 10 };

  /** A window with the page open for typing, or the reader of an iPad. */
  async function session(who: Account | Client, id: string, token?: string) {
    const cookie = typeof who === "string" ? tracker.client[who].cookie : who.cookie;
    class Socket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: token ? {} : { cookie } });
        this.on("error", () => {});
        this.on("close", (_, reason) => void (state.reason = reason.toString()));
      }
    }
    const document = new Y.Doc();
    const nonce = randomBytes(16).toString("hex");
    if (token) document.clientID = 2 ** 32 + createHash("sha256").update(`${token}:${nonce}`).digest().readUIntBE(0, 6);
    const state = { closed: 0, refused: false, reason: "" };
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: `ws://${base}${token ? DEVICE_COLLAB_PATH : "/collab"}`,
      WebSocketPolyfill: Socket,
      // A window asks again at once. A device may do so only so often in a minute.
      ...(!token && { delay: 50, minDelay: 50 }),
      jitter: false,
    });
    websocketProvider.on("disconnect", () => (state.closed ||= performance.now()));
    const provider = new HocuspocusProvider({
      websocketProvider,
      name: id,
      document,
      token: token ? `${token}.${incarnation}.${nonce}` : "session",
      onAuthenticationFailed: () => (state.refused = true),
      onAuthenticated: () => (state.refused = false),
    });
    provider.attach();
    open.push(provider);
    await expect.poll(() => provider.isSynced || state.refused, soon).toBe(true);
    return { doc: document, provider, state, type: (text: string) => write(document, text) };
  }
  const invite = (id: string, role: string) => owner().post(`/api/pages/${id}/guests`, { email: "e@example.test", role });

  const ways: Record<string, (id: string, project?: string) => unknown> = {
    "the item is moved": (id) => move(id, tracker.page.b),
    "the item is taken out of every project": (id) => move(id, null),
    "the item is moved by something that is no request": (id, project = tracker.page.b) =>
      sqlite()
        .prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?")
        .run(tracker.column.project, JSON.stringify([project]), id),
    "the item is moved by an assistant": async (id) =>
      ok(await tracker.assistant("O", "update_database_row", { rowId: id, databaseId: tracker.page.items, values: { Project: [tracker.page.b] } })),
    "the item goes to the trash": async (id) => ok(await owner().delete(`/api/pages/${id}`)),
    "the project goes to the trash": async () => ok(await owner().delete(`/api/pages/${tracker.page.a}`)),
    "the project is deleted for good": () => sqlite().prepare("DELETE FROM pages WHERE id = ?").run(tracker.page.a),
    "the share is removed": async () => ok(await owner().delete(`/api/pages/${tracker.page.a}/shares/${tracker.ids.E}`)),
    "the setting is switched off": () => follow(false),
    "the column is deleted": async () => ok(await owner().delete(`/api/databases/${tracker.page.items}/properties/${tracker.column.project}`)),
    "the items go to the trash": async () => ok(await owner().delete(`/api/pages/${tracker.page.items}`)),
    "the projects go to the trash": async () => ok(await owner().delete(`/api/pages/${tracker.page.projects}`)),
    "a page above the items goes to the trash": async () => ok(await owner().delete(`/api/pages/${above.items}`)),
    "a page above the projects goes to the trash": async () => ok(await owner().delete(`/api/pages/${above.projects}`)),
    "they are invited again to read only": async () => ok(await invite(tracker.page.a, "viewer")),
  };
  const above = { items: "", projects: "" };
  /** After them, access is as it was. */
  const put = async () => {
    const { page, workspaceId, ids } = tracker;
    sqlite().prepare("UPDATE pages SET deleted_at = NULL WHERE workspace_id = ?").run(workspaceId);
    if (!sqlite().prepare("SELECT 1 FROM pages WHERE id = ?").get(page.a) || !(await settings()).some(({ id }) => id === tracker.column.project)) return false;
    tracker.unshare("E", page.a);
    tracker.share("E", page.a, "editor");
    sqlite().prepare("UPDATE users SET email = lower(email), email_verified = 1 WHERE id = ?").run(ids.E);
    if (!sqlite().prepare("SELECT 1 FROM access_columns").get()) follow(true);
    return true;
  };

  it.each(Object.entries(ways).map(([way, end]) => ({ way, end })))(
    "ends within a second when $way, and keeps what was typed before and nothing after",
    async ({ way, end }) => {
      // Two of them can't be taken back.
      if (!(await put())) {
        await stop();
        await start();
        await app.listen({ port: 0, host: "127.0.0.1" });
        base = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
        incarnation = sqlite().prepare("SELECT incarnation FROM sync_instance WHERE id = 1").pluck().get() as string;
        await put();
      }
      const { page, workspaceId } = tracker;
      for (const name of ["items", "projects"] as const) {
        above[name] = await owner().createPage(workspaceId, `${SECRET} folder`);
        sqlite().prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(above[name], page[name]);
      }
      const id = await item("Being written", page.a);
      const below = await owner().createPage(workspaceId, "Below it", id);
      // Its page has a link to the one below.
      const typed = "Below it\nTyped before";
      const token = (await tracker.device("H")).authorization.replace("Bearer ", "");
      const [writer, subpage, keeper, tablet] = await Promise.all([session("E", id), session("E", below), session("O", id), session("H", id, token)]);
      const unrelated = await session("O", page.notShared);
      expect([writer, subpage, keeper, tablet].map(({ provider }) => provider.isSynced)).toEqual([true, true, true, true]);
      writer.type("Typed before");
      subpage.type("Typed below, before");
      await expect.poll(() => textOf(keeper.doc), soon).toContain("Typed before");

      const from = performance.now();
      await end(id);
      // On its way before their window knows of anything.
      writer.type("Typed after");
      subpage.type("Typed below, after");
      await expect.poll(() => writer.state.closed && subpage.state.closed, soon).toBeTruthy();
      const took = Math.max(writer.state.closed, subpage.state.closed) - from;
      expect(took).toBeLessThan(1000);
      const readsOn = way.includes("read only");
      await expect.poll(() => (readsOn ? writer.provider.isSynced : writer.state.refused && subpage.state.refused), soon).toBe(true);
      // The reader of an iPad too, for whom it ended: H has a share of their own through the group.
      if (!readsOn && !way.includes("share")) await expect.poll(() => tablet.state.reason, soon).toBe("document_unavailable");
      writer.type("Typed later");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(textOf(keeper.doc)).not.toMatch(/after|later/);
      if (!/share|read only/.test(way)) expect(unrelated.state.closed).toBe(0);
      close();
      await expect.poll(() => app.collab.documents.size, soon).toBe(0);
      expect([stored(id), stored(below)]).toEqual([typed, "Typed below, before"]);
    },
    30_000,
  );

  it("is refused for an item of another project as for one that doesn't exist, and goes on for everybody a move doesn't concern", async () => {
    await put();
    const { page } = tracker;
    for (const account of ["G", "E", "V", "H", "S"] as const)
      for (const id of [page.inB, page.none, page.belowB, "invented"]) {
        const { state, provider, doc } = await session(account, id);
        expect([state.refused, provider.isSynced, textOf(doc)], `${account}: ${id}`).toEqual([true, false, ""]);
      }
    close();
    const id = await item("Shared twice", page.a);
    const [writer, reader, single, other, keeper] = await Promise.all([
      session("E", id),
      session("V", id),
      session("S", page.alone),
      session("E", page.plain),
      session("O", id),
    ]);
    // From one of their projects to the other: nobody has to connect again, but H would.
    await move(id, page.empty);
    writer.type("Still mine");
    await expect.poll(() => textOf(keeper.doc), soon).toContain("Still mine");
    // Another item leaves: only those who have it open are asked again.
    await move(id, page.b);
    await expect.poll(() => writer.state.refused && reader.state.refused, soon).toBe(true);
    expect([single, other, keeper].map(({ state }) => state.closed)).toEqual([0, 0, 0]);
    // The one shared alone stays open to them wherever it goes.
    await move(page.alone, page.b);
    single.type("Mine alone");
    await expect.poll(() => stored(page.alone), soon).toContain("Mine alone");
    expect(single.state.closed).toBe(0);
    await move(page.alone, page.a);
  });

  it("begins again for whoever may write now, and couldn't", async () => {
    const { page } = tracker;
    tracker.unshare("V", page.empty);
    tracker.share("V", page.empty, "editor");
    const id = await item("From reading to writing", page.a);
    const [reader, keeper] = await Promise.all([session("V", id), session("O", id)]);
    reader.type("Not yet");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(textOf(keeper.doc)).toBe("");
    await move(id, page.empty);
    await expect.poll(() => textOf(keeper.doc), soon).toContain("Not yet");
    reader.type("Now");
    await expect.poll(() => stored(id), soon).toBe("Not yet\nNow");
    // One that was in no project before, and was theirs to read by itself.
    const loose = await item("In no project", null);
    tracker.share("V", loose, "viewer");
    const waiting = await session("V", loose);
    waiting.type("Waiting");
    await move(loose, page.empty);
    await expect.poll(() => stored(loose), soon).toBe("Waiting");
    // Locked, it takes no text from anybody: then a better role is no reason to connect again.
    const locked = await item("Locked", page.a);
    ok(await owner().patch(`/api/pages/${locked}`, { locked: true }));
    const still = await session("V", locked);
    ways["the item is moved by something that is no request"]!(locked, page.empty);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(still.state.closed).toBe(0);
  });

  it("ends whatever takes the page out of their reach, and nobody else's", async () => {
    await put();
    const { page, workspaceId } = tracker;
    const other = (ok(await owner().post("/api/workspaces", { name: `${SECRET} other space` })).workspace as Json).id as string;
    const id = await item("With one below", page.a);
    const update = (set: string, value: unknown, on: string) => () =>
      sqlite().prepare(`UPDATE pages SET ${set} = ? WHERE @on IN (id, parent_id)`).run(value, { on });
    const below = await owner().createPage(workspaceId, "Below it", id);
    const steps = [
      [below, update("parent_id", null, below), () => sqlite().prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(id, below)],
      [id, update("workspace_id", other, page.items), update("workspace_id", workspaceId, page.items)],
      [id, update("template", 1, page.a), update("template", 0, page.a)],
    ] as const;
    for (const [open, end, back] of steps) {
      const writer = await session("E", open);
      expect(writer.provider.isSynced).toBe(true);
      end();
      await expect.poll(() => writer.state.refused, soon).toBe(true);
      back();
      close();
    }
    // An assistant that may only see this space puts something away. What its owner has open elsewhere is no concern of it.
    const elsewhere = await owner().createPage(other, `${SECRET} page`);
    const [writer, keeper] = await Promise.all([session("E", id), session("O", elsewhere)]);
    ok(await tracker.assistant("O", "trash_page", { pageId: page.a }));
    await expect.poll(() => writer.state.refused, soon).toBe(true);
    expect(keeper.state.closed).toBe(0);
    await put();
  }, 30_000);

  it("has everybody connect again if their rights can't be looked up", async () => {
    await put();
    const id = await item("Checked", tracker.page.a);
    const [writer, keeper] = await Promise.all([session("E", id), session("O", id)]);
    const failing = [
      vi.spyOn(app.collab.documents, "keys").mockImplementationOnce(() => {
        throw new Error("for the test");
      }),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    await move(id, tracker.page.b);
    await expect.poll(() => writer.state.refused, soon).toBe(true);
    await expect.poll(() => keeper.state.closed > 0 && keeper.provider.isSynced, soon).toBe(true);
    for (const one of failing) one.mockRestore();
  });

  it("tells an open window of a change within two seconds, and nothing of a hidden one", async () => {
    const { page, client } = tracker;
    const answer = await fetch(`http://${base}/api/events`, { headers: { cookie: client.G.cookie } });
    const reader = answer.body!.getReader();
    let text = "";
    const reading = (async () => {
      for (let part = await reader.read(); !part.done; part = await reader.read()) text += new TextDecoder().decode(part.value);
    })().catch(() => {});
    await expect.poll(() => text, soon).toContain("hello");
    // What came before it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    text = "";
    await change(page.inB, { title: `${SECRET} change` });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(text).toBe("");
    const from = performance.now();
    await change(page.plain, { title: "Plain item, changed" });
    await expect.poll(() => text, soon).toContain(`{"type":"database","pageId":"${page.items}"}`);
    expect(performance.now() - from).toBeLessThan(2000);
    await reader.cancel();
    await reading;
  });
});

it("tests every line of the matrix that names this suite", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "live" ? [place] : [])).sort());
});
