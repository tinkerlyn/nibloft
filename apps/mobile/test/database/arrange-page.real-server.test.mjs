// "Customise page" from the iPad to the browser: what the sheet queues, against a real server, its answers and its tables.
import { expect, it } from "vitest";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { needsRepair, onTopOf } from "../../src/database/presentation/editor";
import { itemContents, itemLayout, openTab } from "../../src/database/page/contents";
import { rowSections } from "../../src/database/rowSections";
import { queueDiscussion } from "../../src/discussion/model";
import {
  addLayout,
  addSection,
  addSingle,
  addTab,
  addView,
  arrangedSections,
  arrangedTabs,
  deleteSection,
  deleteTab,
  headerOf,
  inLayout,
  limitLayout,
  limitProperty,
  limitSection,
  moveProperty,
  pinProperty,
  placeOf,
  placeSection,
  renameSection,
  renameTab,
  resolveLayout,
  setHeader,
  setWithin,
  startDocument,
  stepProperty,
} from "../../src/reuse/presentation";
import { cleanup, fixture, idle, ipad, ok } from "./presentation-server.mjs";

const setup = async (person) => {
  const f = await fixture();
  const { databaseId } = f;
  const browser = person ? await person(f) : f.browser;
  const device = await ipad(f.local, f.instance, browser);
  await device.open({ databaseId });
  const read = (heldId) => device.model.readArrangement(databaseId, heldId);
  let ids = 0;
  return {
    ...f,
    device,
    guest: browser,
    read,
    newId: () => "made-" + ++ids,
    /** As the sheet applies it, with what it shows as the present one. */
    apply: async (document, heldId, named) => {
      const { document: from, properties } = await read(heldId);
      return device.model.changePresentation(databaseId, from, document && onTopOf(document, from, properties), heldId, named);
    },
    send: async () => {
      device.setOffline(false);
      device.later();
      expect(await device.engine.sync()).toEqual(idle);
    },
    refresh: async () => expect(await device.model.refresh({ databaseId })).toBe("current"),
    /** How each view of the browser has the column. */
    column: async (id) =>
      ok(await f.browser.get(`/api/databases/${databaseId}`)).database.views.map(({ config }) => {
        const { hidden = false, auto = false } = config.columns?.find(({ propertyId }) => propertyId === id) ?? {};
        return { hidden, auto };
      }),
  };
};
const shownColumn = { hidden: false, auto: false };
const hiddenColumn = { hidden: true, auto: true };

it.each([false, true])("makes, changes and removes a section and a condition on the iPad (without a connection: %s)", async (offline) => {
  const f = await setup();
  const { device, databaseId, project, note, open, secret, newId } = f;
  const { properties } = await f.read();
  const step = async (document) => {
    device.setOffline(offline);
    await f.apply(document);
    // Here at once, whether it can be sent or not.
    expect((await f.read()).document).toEqual(document);
    if (offline) expect(await f.server()).not.toMatchObject({ document });
    await f.send();
    expect((await f.server()).document).toEqual(document);
    await f.refresh();
    expect(await device.model.readPresentation({ databaseId })).toMatchObject({ document, pending: false });
  };

  let document = addSection(startDocument(properties, newId), newId);
  const made = arrangedSections(document)[1].id;
  document = limitSection(renameSection(document, made, "Of the project"), made, { propertyId: project, isAnyOf: [open] });
  document = limitProperty(moveProperty(document, note, made), note, { propertyId: project, isAnyOf: [open] });
  await step(document);
  expect(await f.column(note)).toEqual([hiddenColumn]);

  document = limitSection(renameSection(document, made, "Of the other"), made, { propertyId: project, isAnyOf: [secret] });
  document = limitProperty(document, note, { propertyId: project, isAnyOf: [open, secret] });
  await step(document);
  expect(await f.column(note)).toEqual([hiddenColumn]);

  document = limitProperty(deleteSection(document, made), note, null);
  await step(document);
  expect(await f.column(note)).toMatchObject([shownColumn]);
  await step(null);
  expect(await device.engine.readNotSent()).toEqual([]);
});

it("tells the iPad the same as the browser about what a new condition does to the views", async () => {
  const f = await setup();
  const { device, databaseId, project, note, open, secret } = f;
  const only = ok(await f.browser.post(`/api/databases/${databaseId}/views`, { name: "Open", type: "table" })).view.id;
  ok(
    await f.browser.patch(`/api/databases/${databaseId}/views/${only}`, {
      config: { filters: [{ propertyId: project, operator: "contains", rowIds: [open] }] },
    }),
  );
  const document = { format: 1, layouts: [], properties: { [note]: { propertyId: project, isAnyOf: [open] } } };
  const answer = await device.model.arrangementPreview.ask(databaseId, document);
  expect(answer).toEqual(ok(await f.browser.post(`/api/databases/${databaseId}/presentation/preview`, { document })));
  expect(answer.columns).toEqual([{ propertyId: note, hidden: 1, kept: 1 }]);
  // Nothing was changed by asking, and what it said is what happens.
  expect(await f.server()).toEqual({ version: 0, document: null });
  await f.apply(document);
  await f.send();
  expect((await f.column(note)).map(({ hidden }) => hidden)).toEqual([true, false]);
  expect(secret).toBeTruthy();
});

it.each(["mine", "theirs"])("keeps both versions when somebody saved in between, and takes the one that is chosen: %s", async (choice) => {
  const f = await setup();
  const { device, note, project, open, newId } = f;
  const { properties } = await f.read();
  const start = startDocument(properties, newId);
  const [first] = arrangedSections(start);
  await f.save(0, start);
  await f.refresh();

  // Two changes made here without a connection, one on the other, and one in the browser.
  device.setOffline(true);
  const one = renameSection(start, first.id, "Mine");
  const mine = limitProperty(one, note, { propertyId: project, isAnyOf: [open] });
  await f.apply(one);
  await f.apply(mine);
  const theirs = stepProperty(renameSection(start, first.id, "Theirs"), properties, note, -1);
  await f.save(1, theirs);
  await f.send();
  await f.refresh();

  expect(await f.server()).toEqual({ version: 2, document: theirs });
  // One entry with all that was done here, and the reason of the first.
  const held = await device.engine.readNotSent();
  expect(held).toHaveLength(1);
  const id = held[0].command.id;
  expect(await f.read(id)).toMatchObject({ document: theirs, editable: true, held: { id, document: mine, reason: "conflicted" } });

  if (choice === "mine") {
    await f.apply(mine, id);
    await f.send();
    expect(await f.server()).toEqual({ version: 3, document: mine });
    expect(await f.column(note)).toEqual([hiddenColumn]);
  } else {
    expect(await device.model.discardArrangement(id)).toBe(true);
    await f.send();
    expect(await f.server()).toEqual({ version: 2, document: theirs });
  }
  await f.refresh();
  expect((await f.read()).document).toEqual(choice === "mine" ? mine : theirs);
  expect(await device.engine.readNotSent()).toEqual([]);
  expect(await device.replica.read("SELECT 1 FROM sync_outbox")).toEqual([]);
});

/** With a header, two tabs, a side column, and the links, the text and the comments in other places than on the standard page. */
const arrangedOnTheWeb = async (f) => {
  const { properties } = await f.read();
  let document = startDocument(properties, f.newId);
  const [first] = arrangedTabs(document);
  document = renameTab(addTab(document, f.newId), first.id, "Report");
  const second = arrangedTabs(document)[1].id;
  document = renameTab(document, second, "Work");
  document = addSection(document, f.newId, "Beside", { tab: second, column: "side" });
  const [main, side] = arrangedSections(document);
  document = moveProperty(document, f.note, side.id);
  document = setHeader(document, { icon: "beside", cover: false }, f.newId);
  for (const id of [f.note, f.project]) document = pinProperty(document, properties, id, null, { max: 15, newId: f.newId });
  const single = (kind) => first.main.find((section) => section.kind === kind).id;
  document = placeSection(document, single("links"), { tab: second, column: "side" });
  document = addSingle(document, f.newId, "comments", { tab: second, column: "main" });
  document = placeSection(document, single("text"), { tab: second, column: "main" });
  const [layout] = document.layouts;
  expect(layout.header).toEqual({ icon: "beside", cover: false, pinned: [f.note, f.project] });
  expect(layout.tabs.map(({ name, main, side }) => [name, main.map(({ kind }) => kind), side.map(({ kind }) => kind)])).toEqual([
    ["Report", ["properties", "backlinks", "activity"], []],
    ["Work", ["comments", "text"], ["properties", "links"]],
  ]);
  await f.save(0, document);
  await f.refresh();
  return { properties, document, main, side };
};
/** The header, and what stands where. */
const kept = ({ layouts: [{ header, tabs }] }) => [
  header,
  tabs.map(({ id, name, main, side }) => [id, name, main.map(({ id }) => id), side.map(({ id }) => id)]),
];

it.each([false, true])(
  "keeps the header, the tabs and the side column of the web when the iPad changes the arrangement (without a connection: %s)",
  async (offline) => {
    const f = await setup();
    const { device, databaseId, note, project, open } = f;
    const { properties, document, main, side } = await arrangedOnTheWeb(f);
    expect(await device.model.readPresentation({ databaseId })).toMatchObject({ document, pending: false });
    device.setOffline(offline);
    let mine = renameSection(document, side.id, "Renamed on the iPad");
    // Up from the first of one tab into the last section of the other.
    mine = limitSection(stepProperty(mine, properties, note, -1), main.id, { propertyId: project, isAnyOf: [open] });
    expect(placeOf(mine, main.id).tab).not.toBe(placeOf(mine, side.id).tab);
    await f.apply(mine);
    await f.send();
    const saved = await f.server();
    expect(saved).toEqual({ version: 2, document: mine });
    expect(kept(saved.document)).toEqual(kept(document));
    expect(arrangedSections(saved.document)).toMatchObject([{ id: main.id, when: { propertyId: project } }, { title: "Renamed on the iPad" }]);
    expect(await device.engine.readNotSent()).toEqual([]);
  },
);

it("keeps them too when mine is chosen over somebody else's, without a property pinned that was deleted since", async () => {
  const f = await setup();
  const { device, databaseId, note, project } = f;
  const { document, side } = await arrangedOnTheWeb(f);
  device.setOffline(true);
  const mine = renameSection(document, side.id, "Mine");
  await f.apply(mine);
  // In the browser: back to standard, and the pinned column goes.
  await f.save(1, null);
  ok(await f.browser.delete(`/api/databases/${databaseId}/properties/${note}`));
  await f.send();
  await f.refresh();
  const [{ command }] = await device.engine.readNotSent();
  await f.apply(mine, command.id);
  await f.send();
  expect(await device.engine.readNotSent()).toEqual([]);
  const { document: saved } = await f.server();
  const [header, columns] = kept(document);
  expect(kept(saved)).toEqual([{ ...header, pinned: [project] }, columns]);
  expect(JSON.stringify(saved)).not.toContain(note);
});

/** Changes the header, the tabs and what stands on them, and makes a layout for the items of one project. */
const arrangedOnTheIpad = (f, document, properties) => {
  let next = addTab(document, f.newId, "Talk");
  const [first, second] = arrangedTabs(next);
  next = addSingle(next, f.newId, "comments", { tab: second.id, column: "side" });
  next = placeSection(next, first.main.find(({ kind }) => kind === "text").id, { tab: second.id, column: "main" });
  next = setHeader(next, { icon: "none", cover: false }, f.newId);
  next = pinProperty(next, properties, f.project, null, { max: 15, newId: f.newId });
  const before = new Set(next.layouts.map(({ id }) => id));
  next = addLayout(next, next.layouts.at(-1).id, { propertyId: f.project, isAnyOf: [] }, "Of the open one", f.newId);
  const { id } = next.layouts.find((layout) => !before.has(layout.id));
  next = limitLayout(next, id, { propertyId: f.project, isAnyOf: [f.open] });
  return { id, document: inLayout(next, id, (alone) => deleteTab(renameTab(alone, arrangedTabs(alone)[1].id, "Only here"), arrangedTabs(alone)[0].id)) };
};

it.each([false, true])("brings tabs, the header and a layout for a type from the iPad to the browser and back (without a connection: %s)", async (offline) => {
  const f = await setup();
  const { device, databaseId, item } = f;
  const { properties } = await f.read();
  const made = arrangedOnTheIpad(f, startDocument(properties, f.newId), properties);
  device.setOffline(offline);
  await f.apply(made.document);
  await f.send();
  expect(await f.server()).toEqual({ version: 1, document: made.document });
  // The item is one of that project: its page in the browser has the new layout.
  const page = ok(await f.browser.get(`/api/databases/${databaseId}/presentation?rowId=${item}`)).document;
  expect(resolveLayout(page, properties, { [f.project]: [f.open] })).toMatchObject({ id: made.id, header: { icon: "none" }, tabs: [{ name: "Only here" }] });

  const theirs = inLayout(made.document, made.id, (alone) =>
    renameTab(setHeader(alone, { icon: "beside" }, f.newId), arrangedTabs(alone)[0].id, "From the web"),
  );
  device.setOffline(offline);
  await f.save(1, theirs);
  device.setOffline(false);
  await f.refresh();
  expect(await device.model.readPresentation({ databaseId })).toMatchObject({ document: theirs, pending: false });
  expect(await device.engine.readNotSent()).toEqual([]);
});

it("loses no layout when one is made on the iPad without a connection and another in the browser", async () => {
  const f = await setup();
  const { device } = f;
  const { properties } = await f.read();
  const start = startDocument(properties, f.newId);
  await f.save(0, start);
  await f.refresh();
  device.setOffline(true);
  const { document: mine } = arrangedOnTheIpad(f, start, properties);
  await f.apply(mine);
  const theirs = addLayout(start, start.layouts[0].id, { propertyId: f.project, isAnyOf: [f.secret] }, "Of the web", f.newId);
  await f.save(1, theirs);
  await f.send();
  await f.refresh();
  expect(await f.server()).toEqual({ version: 2, document: theirs });
  const [{ command }] = await device.engine.readNotSent();
  expect(await f.read(command.id)).toMatchObject({ document: theirs, held: { document: mine, reason: "conflicted" } });
  await f.apply(mine, command.id);
  await f.send();
  expect(await f.server()).toEqual({ version: 3, document: mine });
});

it("puts a view of another database on the pages, with the rows that name the page, as the browser does", async () => {
  const f = await setup();
  const { device, databaseId, browser, item } = f;
  const workspaceId = await browser.personalWorkspace();
  const tasks = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Tasks" })).database;
  const column = async (name) => ok(await browser.post(`/api/databases/${tasks.id}/properties`, { name, type: "relation", config: { databaseId } })).property.id;
  const [first, second] = [await column("Item"), await column("Blocked by")];
  const viewId = tasks.views[0].id;
  // One that was made for a section elsewhere isn't there to be chosen.
  ok(await browser.post(`/api/databases/${tasks.id}/views`, { name: "Of a section", type: "list", owner: { pageId: databaseId, blockId: "elsewhere" } }));

  await f.send();
  await f.refresh();
  expect(await device.model.readShownDatabase(tasks.id)).toBeUndefined();
  const release = await device.model.retainForViewing({ databaseId: tasks.id });
  expect(await device.model.refreshForViewing({ databaseId: tasks.id })).toBe("current");
  const { views, relations } = await device.model.readShownDatabase(tasks.id);
  expect(views).toEqual([{ id: viewId, name: tasks.views[0].name }]);
  expect(relations.map(({ id }) => id)).toEqual([first, second]);
  expect((await f.read()).databases[tasks.id]).toBe("Tasks");

  const start = startDocument((await f.read()).properties, f.newId);
  const place = { tab: arrangedTabs(start)[0].id, column: "side" };
  const added = addView(start, place, { id: "tasks", databaseId: tasks.id, viewId, within: first });
  device.setOffline(true);
  await f.apply(added);
  await f.send();
  expect(await f.server()).toEqual({ version: 1, document: added });
  const shown = `/api/databases/${tasks.id}?page=${item}&section=tasks`;
  expect(ok(await browser.get(shown)).database.views.map(({ id }) => id)).toEqual([viewId]);
  await f.refresh();
  // By their names, for the list and for comparing two versions.
  expect((await f.read()).shown).toMatchObject({ [viewId]: tasks.views[0].name, [first]: "Item" });

  await f.apply(setWithin(added, "tasks", second));
  await f.send();
  expect((await f.server()).document).toEqual(setWithin(added, "tasks", second));
  release();
});

it("leaves sections and tabs alone that the iPad's person isn't told of, as a save from their browser does", async () => {
  const f = await setup(async (f) => {
    const person = await member(f, "editor");
    ok(await f.browser.put(`/api/pages/${f.open}/shares`, { userId: await person.id(), role: "viewer" }));
    return person;
  });
  const { device, databaseId, browser, guest } = f;
  const { properties } = await f.read();
  // A database of the owner alone, and a view of it on the pages: beside the text, and on a tab with nothing else.
  const workspaceId = await browser.personalWorkspace();
  const hidden = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Payroll" })).database;
  const viewId = hidden.views[0].id;
  const view = (id, title) => ({ id, kind: "view", title, folded: false, databaseId: hidden.id, viewId });
  const start = startDocument(properties, f.newId);
  const [layout] = start.layouts;
  const [tab] = layout.tabs;
  const whole = {
    ...start,
    layouts: [
      {
        ...layout,
        tabs: [
          { ...tab, main: [tab.main[0], view("beside", "Salaries"), ...tab.main.slice(1)] },
          { id: "closed", name: "Board only", main: [view("alone", "Bonuses")], side: [] },
          { id: "last", name: "Talk", main: [{ id: "comments", kind: "comments", title: "", folded: false }], side: [] },
        ],
      },
    ],
  };
  await f.save(0, whole);
  await f.refresh();
  const told = (await f.read()).document;
  expect(told.layouts[0].tabs.map(({ id, main }) => [id, main.map(({ id }) => id)])).toEqual([
    [tab.id, tab.main.map(({ id }) => id)],
    ["last", ["comments"]],
  ]);
  const said = JSON.stringify([await device.replica.read("SELECT body FROM database_frames"), await device.replica.read("SELECT frame FROM sync_frames")]);
  for (const name of [hidden.id, viewId, "Salaries", "Board only", "Bonuses"]) expect(said).not.toContain(name);

  // They change nearly everything they see: the tab beside the hidden one goes, and another layout comes.
  const { id, document: changed } = arrangedOnTheIpad(f, told, properties);
  const mine = deleteTab(changed, "last");
  device.setOffline(true);
  await f.apply(mine);
  await f.send();
  expect(await device.engine.readNotSent()).toEqual([]);
  const { version, document: saved } = await f.server();
  expect(version).toBe(2);
  const tabs = saved.layouts.find(({ when }) => !when).tabs;
  expect(tabs.map(({ name }) => name)).toEqual(["", "Board only", "Talk"]);
  expect(tabs[0].main[1]).toEqual(view("beside", "Salaries"));
  expect(tabs[1].main).toEqual([view("alone", "Bonuses")]);
  // The layout they made is a copy of what they saw.
  expect(JSON.stringify(saved.layouts.find((one) => one.id === id))).not.toContain(hidden.id);
  // Without what is hidden it is what they saved, and that is what they still get.
  await f.refresh();
  expect((await f.read()).document).toEqual(mine);

  // The same from their browser makes the same.
  await f.save(2, whole);
  ok(await guest.put(`/api/databases/${databaseId}/presentation`, { baseVersion: 3, document: mine }));
  expect((await f.server()).document).toEqual(saved);
});

it("sends two changes made without a connection in order", async () => {
  const f = await setup();
  const { device, note, project, open, newId } = f;
  const { properties } = await f.read();
  device.setOffline(true);
  const one = addSection(startDocument(properties, newId), newId);
  const two = limitProperty(moveProperty(one, note, arrangedSections(one)[1].id), note, { propertyId: project, isAnyOf: [open] });
  await f.apply(one);
  await f.apply(two);
  await f.send();
  expect(
    device.posts
      .flat()
      .filter(({ type }) => type === "presentation.update")
      .map(({ payload }) => payload.document),
  ).toEqual([one, two]);
  expect(await f.server()).toEqual({ version: 2, document: two });
  expect(await device.engine.readNotSent()).toEqual([]);
});

it("keeps a change that asks for a column deleted since, and sends it once it is repaired", async () => {
  const f = await setup();
  const { device, databaseId, note, project, open, newId } = f;
  const { properties } = await f.read();
  device.setOffline(true);
  const kept = renameSection(startDocument(properties, newId), "made-1", "Mine");
  const document = limitProperty(kept, note, { propertyId: project, isAnyOf: [open] });
  await f.apply(document);
  ok(await f.browser.delete(`/api/databases/${databaseId}/properties/${project}`));
  await f.send();
  await f.refresh();
  const [{ command }] = await device.engine.readNotSent();
  const review = await f.read(command.id);
  expect(review).toMatchObject({ document: null, held: { document, reason: "validation" } });
  expect(review.held.message).toBeTruthy();
  expect(needsRepair(document, null, review.properties)).toBe(true);

  await f.apply(limitProperty(document, note, null), command.id);
  await f.send();
  const saved = (await f.server()).document;
  // The place of the deleted column went with it, nothing else.
  expect(saved).toEqual(onTopOf(kept, null, review.properties));
  expect(arrangedSections(saved)).toMatchObject([
    { title: "Mine", items: properties.filter(({ id, type }) => type !== "title" && id !== project).map(({ id }) => ({ propertyId: id })) },
  ]);
  expect(await device.engine.readNotSent()).toEqual([]);
});

const member = async (f, role) => {
  const person = await inviteUser(f.instance.app, f.browser, { name: "Editor", email: "editor@example.test", password: "editor-password", locale: "en" });
  ok(await f.browser.put(`/api/pages/${f.databaseId}/shares`, { userId: await person.id(), role }));
  return person;
};

it("keeps a change that isn't allowed any more, to be used when it is again", async () => {
  const f = await setup((f) => member(f, "editor"));
  const { device, databaseId, newId } = f;
  const { properties } = await f.read();
  device.setOffline(true);
  const document = startDocument(properties, newId);
  await f.apply(document);
  const share = async (role) => ok(await f.browser.put(`/api/pages/${databaseId}/shares`, { userId: await f.guest.id(), role }));
  await share("viewer");
  await f.send();
  await f.refresh();
  expect(await f.server()).toEqual({ version: 0, document: null });
  const [{ command }] = await device.engine.readNotSent();
  expect(await f.read(command.id)).toMatchObject({ document: null, editable: false, held: { document, reason: "access_changed" } });
  await expect(f.apply(document, command.id)).rejects.toThrow();
  expect(await device.engine.readNotSent()).toHaveLength(1);

  // Nothing of a database that is gone for them is shown. It isn't thrown away either.
  ok(await f.browser.delete(`/api/pages/${databaseId}/shares/${await f.guest.id()}`));
  await f.send();
  expect(await device.engine.readNotSent()).toEqual([]);
  await share("viewer");
  await f.send();
  expect(await device.engine.readNotSent()).toHaveLength(1);

  await share("editor");
  await f.send();
  await f.refresh();
  expect((await f.read(command.id)).editable).toBe(true);
  await f.apply(document, command.id);
  await f.send();
  expect(await f.server()).toEqual({ version: 1, document });
  expect(await device.engine.readNotSent()).toEqual([]);
});

it.each([false, true])("saves what somebody can't see as it was, as the browser does, and doesn't name it (access to a part: %s)", async (on) => {
  usePartialDatabases(on);
  cleanup.push(async () => usePartialDatabases(false));
  // The items are shared with them, the projects are not, except for one.
  const f = await setup(async (f) => {
    const person = await member(f, "editor");
    ok(await f.browser.put(`/api/pages/${f.open}/shares`, { userId: await person.id(), role: "viewer" }));
    return person;
  });
  const { device, databaseId, note, project, open, secret, newId } = f;
  const { properties } = await f.read();
  const start = startDocument(properties, newId);
  const [first] = arrangedSections(start);
  const limited = limitSection(limitProperty(start, note, { propertyId: project, isAnyOf: [secret, open] }), first.id, {
    propertyId: project,
    isAnyOf: [secret],
  });
  await f.save(0, limited);
  await f.refresh();
  const arrangement = await f.read();
  expect(arrangement.document).toEqual(limited);
  // The browser gets the same document for them, and the same names: of what they can read only.
  expect(ok(await f.guest.get(`/api/databases/${databaseId}/presentation`)).document).toEqual(limited);
  const { related } = ok(await f.guest.get(`/api/databases/${databaseId}`)).database;
  expect(Object.keys(arrangement.related)).toEqual(Object.keys(related));
  expect(Object.keys(arrangement.related)).toEqual(on ? [open] : []);
  expect(JSON.stringify(await device.replica.read("SELECT body FROM database_frames"))).not.toContain('"Secret"');

  const changed = renameSection(stepProperty(limited, properties, note, -1), first.id, "Renamed");
  await f.apply(changed);
  await f.send();
  expect(await f.server()).toEqual({ version: 2, document: changed });
  // The same through the browser's route.
  const again = renameSection(changed, first.id, "Again");
  ok(await f.guest.put(`/api/databases/${databaseId}/presentation`, { baseVersion: 2, document: again }));
  expect(await f.server()).toEqual({ version: 3, document: again });
});

it("puts an item's page together as the web arranged it, also without a connection, and for a guest from their part alone", async () => {
  const f = await setup();
  const { device, databaseId, item, note, project, secret, browser, instance, local } = f;
  const extra = ok(await browser.post(`/api/databases/${databaseId}/properties`, { name: "Extra", type: "text", config: {} })).property.id;
  const plain = (kind) => ({ id: kind, kind, title: "", folded: false });
  const fields = (id, ids, extra = {}) => ({
    ...plain("properties"),
    id,
    title: id,
    items: ids.map((propertyId) => ({ propertyId, show: "always" })),
    ...extra,
  });
  const document = (name) => ({
    format: 1,
    layouts: [
      {
        id: "l",
        name: "",
        header: { icon: "beside", cover: false, pinned: [project, note] },
        tabs: [
          {
            id: "a",
            name,
            main: [fields("Plan", [note]), plain("text")],
            side: [fields("Of the secret", [extra], { when: { propertyId: project, isAnyOf: [secret] } })],
          },
          { id: "b", name: "Talk", main: [plain("comments"), plain("backlinks")], side: [] },
        ],
      },
    ],
    properties: {},
  });
  /** The page as `DatabaseRowPage` reads it: its header, and the tabs with their sections. */
  const drawn = async (one, selection) => {
    const view = one.model.openView(selection, { rowPageId: item });
    try {
      const { info, rows, arrangement } = await view.readRowWindow(item);
      const properties = info.schema.properties.filter(({ type }) => type !== "title");
      const { values } = rows[0].row;
      const stored = resolveLayout(arrangement.document, properties, values);
      const layout = itemLayout(stored);
      const { sections, hidden, pinned } = rowSections({ document: arrangement.document, layout: stored, folds: {}, properties, values, view: "all" });
      const contents = itemContents({ layout, sections, hidden: hidden.length, links: false, draws: () => true, folds: {} });
      const { tabs } = openTab({ layout, contents, writing: false });
      return {
        icon: headerOf(stored).icon,
        pinned: pinned.map(({ name }) => name),
        tabs: tabs.map(({ name }) => name),
        sections: sections.map(({ title }) => title),
      };
    } finally {
      view.close();
    }
  };
  await f.save(0, document("Work"));
  await f.refresh();
  const whole = { icon: "beside", pinned: ["Project", "Note"], tabs: ["Work", "Talk"] };
  expect(await drawn(device, { databaseId })).toMatchObject(whole);

  // Renamed on the web while the iPad has no connection: it goes on with what it has, and has the new one after.
  device.setOffline(true);
  await f.save(1, document("Renamed"));
  expect(await drawn(device, { databaseId })).toMatchObject(whole);
  device.setOffline(false);
  await f.refresh();
  expect(await drawn(device, { databaseId })).toMatchObject({ ...whole, tabs: ["Renamed", "Talk"] });

  const guest = await inviteUser(instance.app, browser, { name: "Guest", email: "one@example.test", password: "guest-password", locale: "en" });
  ok(await browser.put(`/api/pages/${item}/shares`, { userId: await guest.id(), role: "editor" }));
  const theirs = await ipad(local, instance, guest);
  await theirs.open({ databaseId, rowId: item });
  const part = await drawn(theirs, { databaseId, rowId: item });
  expect(part).toMatchObject({ icon: "beside", tabs: ["Renamed", "Talk"] });
  // The section that names the project they can't read isn't on their iPad, by its title neither.
  expect(part.sections).not.toContain("Of the secret");
  expect(JSON.stringify(await theirs.replica.read("SELECT body FROM database_frames"))).not.toContain("Of the secret");
});

it("lets the first comment on an item be written by whoever may comment in its database, also without a connection", async () => {
  const f = await setup();
  const { device, databaseId, item, browser, instance, local } = f;
  // The item isn't in the list of pages: what they may do there is what they may do in the database.
  expect(await device.replica.read("SELECT 1 FROM sync_frames WHERE key = ?", ["page:" + item])).toEqual([]);
  const comments = async () => ok(await browser.get(`/api/pages/${item}/comments`)).threads.flatMap((thread) => thread.comments.map(({ body }) => body));
  await device.engine.refreshDiscussion(item);
  expect(await device.engine.readDiscussion(item, true)).toMatchObject({ status: "ready", threads: [], canComment: true });
  device.setOffline(true);
  await queueDiscussion(device.engine, item, "", "Owner", { type: "comment.create", body: "The first one" }, "owner");
  expect(await comments()).toEqual([]);
  await f.send();
  await device.engine.sync();
  expect(await comments()).toEqual(["The first one"]);
  expect(await device.engine.readNotSent()).toEqual([]);

  for (const [role, canComment] of [
    ["commenter", true],
    ["viewer", false],
  ]) {
    const person = await inviteUser(instance.app, browser, { name: role, email: `${role}@example.test`, password: "guest-password", locale: "en" });
    ok(await browser.put(`/api/pages/${databaseId}/shares`, { userId: await person.id(), role }));
    const theirs = await ipad(local, instance, person);
    await theirs.open({ databaseId });
    await theirs.engine.refreshDiscussion(item);
    expect(await theirs.engine.readDiscussion(item, true)).toMatchObject({ status: "ready", canComment });
    const written = queueDiscussion(theirs.engine, item, "", role, { type: "comment.create", body: role }, await person.id());
    if (canComment) await written;
    else await expect(written).rejects.toThrow();
  }
});
