import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentDrafts } from "../../../src/document/drafts";
import { markReset } from "../../../src/sync/catalog";
import { page } from "../../downloads/fixtures";
import { author, START } from "./access-fixture";
import { draftRow, rowsDevice } from "./row-fixture";
import { world } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => bytes.set(randomBytes(bytes.length)) }));
vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/**
 * What is typed in the instant in which the account's access changes: shown, and not yet stored. The cases named "known
 * gap" say what is lost today, step by step. One that is closed has to change its test here.
 */
type App = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["launch"]>>;

/** A shared page open in the editor, with " one" typed and stored. */
async function editing() {
  const w = await world(cleanup, [page("p")], { team: true });
  w.server.web("p", author().append("Start"));
  const app = await w.launch();
  await app.download();
  const pane = app.open();
  await app.settle();
  expect(pane.type(" one").status).toBe("applied");
  await app.settle();
  expect(await typed(app)).toEqual([" one"]);
  return { app, pane };
}
const typed = async (app: App) => (await app.edits()).map((edit) => edit.typed);
/** Starts `change`, types " two" before it is written, and lets both end. The editor shows what was typed. */
async function typeDuring({ app, pane }: Awaited<ReturnType<typeof editing>>, change: () => Promise<unknown>) {
  const changing = change();
  expect(pane.type(" two").status).toBe("applied");
  expect(pane.text()).toEqual(["Start one two"]);
  await changing;
  await app.settle();
}

describe("a word typed in the editor", () => {
  it("is stored when the catalog is refreshed and the access stays as it was", async () => {
    const open = await editing();
    await typeDuring(open, () => open.app.publish());
    expect(await typed(open.app)).toEqual([" one", " two"]);
  });

  it("is stored when its write came before the lock", async () => {
    const { app, pane } = await editing();
    pane.type(" two");
    await app.publish({ frames: [] });
    await app.settle();
    expect(await typed(app)).toEqual([" one", " two"]);
    expect(await app.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: "p" }]);
  });

  it.each<[string, object]>([
    ["the page is taken away", { frames: [] }],
    ["the account may only read it from now on", { frames: [{ ...page("p"), role: "viewer" }] }],
  ])("known gap: is lost when %s in a write that comes before its own; what was stored is locked", async (_how, catalog) => {
    const open = await editing();
    await typeDuring(open, () => open.app.publish(catalog));
    expect(await typed(open.app)).toEqual([" one"]);
    expect(await open.app.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: "p" }]);
  });

  it("known gap: is lost when a check of the account's access begins before its write, though the access turns out unchanged", async () => {
    const open = await editing();
    await typeDuring(open, () => open.app.replica.write((tx) => markReset(tx, "access_changed")));
    await open.app.publish();
    await open.app.settle();
    expect(open.pane.text()).toEqual(["Start one"]);
    expect(await typed(open.app)).toEqual([" one"]);
  });

  it("known gap: is lost when the account signs out before its write", async () => {
    const { app, pane } = await editing();
    expect(pane.type(" two").status).toBe("applied");
    // As `beginRecovery` in `sync/native.ts`: the account's stores are unavailable at once, before anything is awaited.
    app.kill();
    await app.drafts.journal.settled();
    expect(await typed(app)).toEqual([" one"]);
  });
});

it("known gap: a plain-text draft's change is lost when the account signs out while its save waits; what was saved stays", async () => {
  const d = await rowsDevice([], { team: true });
  await d.publish([page("mine", "own")]);
  await (await draftRow(d, "mine", null)).save("One");
  let available = true;
  const drafts = new DocumentDrafts(
    d.replica,
    () => available,
    d.newId,
    () => true,
    () => START,
  );
  cleanup.push(drafts.retain("mine"));
  const { base } = (await drafts.read("mine"))!;
  const rows = () => d.replica.read("SELECT operation_id, bytes FROM document_updates WHERE page_id = 'mine' ORDER BY sequence");
  const before = await rows();
  const typing = drafts.typing("mine");

  const saving = drafts.save("mine", "One two", base);
  available = false;
  await expect(saving).rejects.toMatchObject({ code: "cancelled" });
  // Nor does the way that keeps a change typed before a lock take it: it has no account to store it for.
  expect(typing && (await drafts.keepOvertaken("mine", "One two", base, typing))).toBeUndefined();
  expect(await rows()).toEqual(before);
  available = true;
  expect(await drafts.read("mine")).toMatchObject({ text: "One" });
});
