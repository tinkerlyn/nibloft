import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DocumentDrafts } from "../../../src/document/drafts";
import { RECOVERED_TEXT } from "../../../src/document/edit/access";
import { acknowledgeDocumentUpdate } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { page } from "../../downloads/fixtures";
import { build11, legacyDevice } from "./legacy-device";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

type Legacy = Awaited<ReturnType<typeof legacyDevice>>;

const unsent = (d: Legacy, id: string) =>
  d.replica.read<{ operation_id: string; bytes: Uint8Array }>(
    "SELECT operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
    [id],
  );
const retired = async (d: Legacy, id: string) =>
  (await d.replica.read<{ retired: number }>("SELECT retired FROM document_drafts WHERE page_id = ?", [id]))[0]?.retired;
const sent = (d: Legacy) => d.requests.flatMap(({ ids, updates }) => ids.map((id, index) => ({ id, bytes: Buffer.from(updates[index]!, "base64url") })));

/** A page created on an iPad running build 11, whose first line reached the server. */
async function sentFirstLine(text: string) {
  const d = await legacyDevice();
  const id = await d.createPage(text);
  await d.publish([page(id)]);
  await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
  // This build's sender needs the newer tables, so the row is put on the server and acknowledged as build 11 would.
  const [first] = await unsent(d, id);
  d.server.handle(id, d.generation(), [{ id: first!.operation_id, update: Buffer.from(first!.bytes).toString("base64url") }]);
  await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, id, first!.operation_id));
  return { d, id };
}

/**
 * Build 11 ended access with a second line unsent: its purge copied the page's unsent rows into sync_detached_updates
 * and deleted the page's rows and body. Access is granted again, and the person types on the server's body.
 */
async function grantedAgain(text: string, typed: (seen: string) => string) {
  const { d, id } = await sentFirstLine(text);
  await d.drafts.save(id, `${text}\nUnsent at revocation`, (await d.drafts.read(id))!.base);
  await d.replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_detached_updates" },
      `INSERT INTO sync_detached_updates(page_id, operation_id, bytes)
       SELECT page_id, operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0`,
      [id],
    );
    yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id }, "DELETE FROM document_updates WHERE page_id = ?", [id]);
  });
  await d.download(id);
  const read = await d.drafts.read(id);
  expect(read).toMatchObject({ text });
  await d.drafts.save(id, typed(read!.text), read!.base);
  const after = await unsent(d, id);
  expect(after).toHaveLength(1);
  return { d, id, after };
}

describe("a page created on this iPad, on a replica build 11 wrote", () => {
  it("is opened with build 11's migrations, which end at the draft lifecycle", () => {
    expect(build11.at(-1)!.id).toBe(601);
  });

  it("sends an unsent row build 11 wrote once, with its ID and bytes, and keeps the draft", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nSecond line", (await d.drafts.read(id))!.base);
    const before = await unsent(d, id);
    await d.upgrade();
    await d.publish([page(id)]);
    expect(await unsent(d, id)).toEqual(before);
    expect(await retired(d, id)).toBe(0);
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(before.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph>");
  });

  it("granted again after build 11 set rows aside: sends what was typed after the grant as build 11 would, and only the set-aside rows become text", async () => {
    const { d, id, after } = await grantedAgain("First line", (seen) => `${seen}\nTyped after the grant`);
    await d.upgrade();
    await d.publish([page(id)]);
    // The first catalog write turns the rows build 11 set aside into text and leaves the draft and its row as they were.
    expect(await unsent(d, id)).toEqual(after);
    expect(await retired(d, id)).toBe(0);
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([{ operation_id: RECOVERED_TEXT }]);
    expect(await d.recovered(id)).toBe("\nUnsent at revocation");
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(after.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Typed after the grant</paragraph>");
    // Once the body holds every row, the draft retires as any draft does, and the reader offers what was set aside.
    await d.download(id);
    const reader = new DocumentDrafts(d.replica, () => true, d.newId);
    expect(await reader.read(id)).toBeUndefined();
    expect(await reader.read(id)).toEqual({ text: "\nUnsent at revocation", issue: "ended", recovered: true });
  });

  it("granted again after build 11 set rows aside: sends a row that pressed Enter in the person's own sent line, whose earlier row build 11 deleted", async () => {
    const { d, id, after } = await grantedAgain("First line of mine", () => "First line\n of mine, continued by me");
    await d.upgrade();
    await d.publish([page(id)]);
    expect(await unsent(d, id)).toEqual(after);
    expect(await retired(d, id)).toBe(0);
    expect(await d.recovered(id)).toBe("\nUnsent at revocation");
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(after.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph> of mine, continued by me</paragraph>");
  });
});
