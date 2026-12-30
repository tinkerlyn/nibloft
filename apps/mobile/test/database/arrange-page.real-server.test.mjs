// "Customise page" from the iPad to the browser: what the sheet queues, against a real server, its answers and its tables.
import { expect, it } from "vitest";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { needsRepair, onTopOf } from "../../src/database/presentation/editor";
import {
  addSection,
  addSingle,
  addTab,
  arrangedSections,
  arrangedTabs,
  deleteSection,
  limitProperty,
  limitSection,
  moveProperty,
  pinProperty,
  placeOf,
  placeSection,
  renameSection,
  renameTab,
  setHeader,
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

/** The header, the tabs, the side column and the places of the links, the text and the comments, which only the web's editor changes. */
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
/** Everything of a layout that the iPad's editor doesn't show. */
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
