import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A repair that could not be stored (`read-write-fails.test.ts`) on a page the sender then stops: the request on its way
 * is refused because the page was locked, or access went away for a moment. The block must end when the catalog allows
 * the page again, as it does without a lost repair; then the page reads, repairs and sends.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const count = (value: string, piece: string) => value.split(piece).length - 1;

describe.each([false, true])("a block that comes while a repair is not stored (strict: %s)", { timeout: 30_000 }, (strict) => {
  it.each(["locked", "forbidden", "hidden"] as const)("%s: once it ends, the open page sends its rows with the browser's words", async (access) => {
    const w = await world(cleanup, undefined, { strict });
    const web = author(2);
    cleanup.push(async () => web.destroy());
    const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
    const type = (index: number, value: string) => {
      const before = Y.encodeStateVector(web.doc);
      const text = (lines.get(index) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(text.length, value);
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    };
    writeContent(
      lines,
      ["Alpha line", "Beta line", "Gamma line"].map((line) => content.paragraph(null, line)),
    );
    w.server.web("p", Y.encodeStateAsUpdate(web.doc));
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    d.setOnline(() => false);
    d.sendContext.online = () => false;
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    type(1, " wone");

    // The request with the join is on its way as the browser types on and the page is refused; before the refusal
    // arrives, the page's own read calls for a repair whose write fails twice.
    const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
    const write = replica.write.bind(replica);
    const { journal } = d.drafts;
    const queueRead = journal.queueRead.bind(journal);
    let left = 0;
    let failed = 0;
    replica.write = (...args: unknown[]) => {
      if (!left) return write(...args);
      left--;
      failed++;
      return Promise.reject(new Error("disk I/O error"));
    };
    const wire = d.sendContext.wire;
    const send = wire.send.bind(wire);
    let first = true;
    wire.send = async (...args) => {
      if (!first) return send(...args);
      first = false;
      type(1, " wtwo");
      w.server.access.set("p", access);
      const refused = await send(...args).then(
        () => undefined,
        (error: unknown) => error,
      );
      w.server.access.delete("p");
      journal.queueRead = (...read) => {
        if (read[2].length && !failed) {
          left = 2;
          w.fault.snapshot = () => new ConnectionError("server_error", { status: 500 });
        }
        return queueRead(...read);
      };
      await w.time.advance(PROBE_INTERVAL);
      throw refused;
    };
    d.setOnline(() => true);
    d.sendContext.online = () => d.alive();
    await d.send();
    await d.settle();
    expect(failed).toBe(2);
    expect((await d.head())?.blocked).toBe(access === "hidden" ? "gone" : access);
    expect((await d.rows()).length).toBeGreaterThan(0);

    w.fault.snapshot = undefined;
    await d.publish();
    await d.settle();
    for (let i = 0; i < 6; i++) {
      d.drafts.sender.resume();
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    const page = paragraphs(w.server.doc("p")).join("|");
    expect({ rows: (await d.rows()).length, state: d.sessions.session("p")?.state }).toEqual({ rows: 0, state: { status: "open", readOnly: null } });
    expect(["Alpha", "Beta line", "Gamma", "wone", "wtwo"].filter((word) => count(page, word) !== 1)).toEqual([]);
    expect(a.text().join("|")).toBe(page);
  });
});
