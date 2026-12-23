import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { recordDraftText } from "../../../src/document/edit/access";
import { LOCALES, tIn } from "../../../src/reuse/i18n";
import { appendDocumentUpdate } from "../../../src/storage";
import { page } from "../../downloads/fixtures";
import { author, device } from "./access-fixture";
import { database, draftRow, rowsDevice } from "./row-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

/** Why the reader says recovered typing is offered, and that the note below it is true of the text above. */

type Rows = Awaited<ReturnType<typeof rowsDevice>>;
/** Signs in again with a draft row that builds on text no copy holds: its draft becomes recovery text. */
async function unplaceable(d: Rows, id: string, list: () => Promise<unknown>) {
  const lost = author();
  lost.append("never reached the server");
  await d.replica.write(function* (tx) {
    const operationId = d.newId();
    yield* appendDocumentUpdate(tx, { pageId: id, operationId, bytes: lost.append("Third line"), origin: "local" });
    yield* recordDraftText(tx, id, operationId, "\nThird line");
  });
  d.server.session = "session-2";
  await list();
  await d.flush();
  await d.flush();
}

describe("typing whose place in the page is gone", () => {
  it("keeps its line breaks, and the note does not say otherwise in any language", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    await d.publish([database(), page("p")]);
    await d.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: "p" }, "INSERT INTO document_drafts(page_id, create_id, session, generation) VALUES ('p', 'create-p', ?, ?)", [
        d.session(),
        d.generation(),
      ]),
    );
    d.drafts.retain("p");
    const base = await d.drafts.save("p", "First line");
    await d.drafts.save("p", "First line\nSecond line", base);
    await unplaceable(d, "p", () => d.publish([database(), page("p")], { session: "session-2" }));
    expect(await d.drafts.read("p")).toEqual({ text: "First line\nSecond line\nThird line", issue: "dependencies", recovered: true });
    const breaks = { en: "line", de: "Zeile", es: "línea", fr: "ligne", it: "rig" };
    for (const locale of LOCALES) expect(tIn(locale, "mobileDocumentEditor.recoveredNote")).not.toContain(breaks[locale]);
  });

  it("gives the same reason for a database row that can be read, and only one that cannot is said to be removed", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    const draft = await draftRow(d, "r1");
    await draft.save(`${await draft.text()}\nmine`);
    await unplaceable(d, "r1", async () => {
      await d.publish([database()], { session: "session-2" });
      await d.upsert("r1");
    });
    expect(await d.readable("r1")).toBe(true);
    expect(await draft.read()).toEqual({ text: "mine\nThird line", issue: "dependencies", recovered: true });
    await d.publish([]);
    expect(await draft.read()).toEqual({ text: "mine\nThird line", issue: "gone", recovered: true });
  });
});

/** Page `p` whose access ended with typing unsent, listed again since. */
async function accessReturned(kind: "draft" | "editor") {
  const d = await device([page("p")]);
  if (kind === "editor") {
    await d.type(author().append("typed"), "typed");
    await d.drafts.journal.settled();
  } else {
    await d.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: "p" }, "INSERT INTO document_drafts(page_id, create_id, session, generation) VALUES ('p', 'create-p', ?, ?)", [
        d.session(),
        d.generation(),
      ]),
    );
    d.drafts.retain("p");
    await d.drafts.save("p", "typed");
  }
  await d.publish([]);
  expect(await d.drafts.read("p")).toEqual({ text: "typed", issue: "gone", recovered: true });
  await d.publish([page("p")]);
  return d;
}

describe("typing recovered because access ended, once access is back", () => {
  it("is explained by the access that ended, for a draft", async () => {
    const d = await accessReturned("draft");
    expect(await d.drafts.read("p")).toEqual({ text: "typed", issue: "ended", recovered: true });
  });

  // Nothing records why editor typing became recovery text (a draft has `access_ended`), so the reader takes the other
  // cause. Before the editor is switched on (README, Not yet supported).
  it("is offered for editor typing too, as if the part of the page were gone", async () => {
    const d = await accessReturned("editor");
    expect(await d.drafts.read("p")).toMatchObject({ text: "typed", issue: "dependencies", recovered: true });
  });
  it.fails("FAULT: is explained by the access that ended, for editor typing", async () => {
    const d = await accessReturned("editor");
    expect((await d.drafts.read("p"))!.issue).toBe("ended");
  });
});
