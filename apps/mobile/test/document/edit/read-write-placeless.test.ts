import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Typing whose place a body stored under the open page takes away, on a disk that fails (the edit README, "Not yet
 * supported", "A newer body an open session applies"). The iPad types "Mine " before "Mid line", unsent, and a browser
 * joins Mid into "Alpha line". The page's repair carries the typing along to the browser's copy. When that write fails
 * twice, the page's next build finds the place gone and makes the typing recovery text (`recoverPlaceless`). Only a build
 * of the open page does so: when the page closes before one has stored it, the sender sends the row as it is, the server
 * collects the typing with its paragraph, and it is on no device. Seed 83060 of `failing-disk.random.test.ts` with every
 * second write failing ends that way. While the rows of a closed page still waited up to a minute after the failure, the
 * walk opened the page again within it, and that build made the recovery text.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

type Then = "Retry" | "closed" | "closed and opened" | "killed";
type Fails = { repair: number; reload: number; recovery: number };

/** Fails the next writes of the journal (the repair's), of the page's build and of the recovery text. */
function failWrites(d: Launch, left: Fails) {
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  replica.write = (...args: unknown[]) => {
    const body = String(args[0]);
    const kind = body.includes("recoveryLocked")
      ? "repair"
      : body.includes("readSession")
        ? "reload"
        : body.includes("storedServerState")
          ? "recovery"
          : undefined;
    if (!kind || !left[kind]) return write(...args);
    left[kind]--;
    return Promise.reject(new Error("disk I/O error"));
  };
}

async function run(strict: boolean, then: Then, fails: Partial<Fails> = {}) {
  const w = await world(cleanup, undefined, { strict });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const save = (change: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() =>
    writeContent(
      lines,
      ["Alpha line", "Mid line"].map((line) => content.paragraph(null, line)),
    ),
  );
  let d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  save(() => {
    const first = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    first.insert(first.length, " Mid line");
    lines.delete(1, 1);
  });
  expect(a.insert(1, 0, "Mine ").status).toBe("applied");
  await d.settle();

  const left = { repair: 2, reload: 0, recovery: 0, ...fails };
  failWrites(d, left);
  await d.download();
  await d.settle();
  expect(left).toEqual({ repair: 0, reload: 0, recovery: 0 });
  if (then.startsWith("closed")) a.close();
  else if (then === "Retry") d.sessions.session("p")!.retry();
  else {
    d.kill();
    d = await w.launch();
    d.open();
  }
  if (then === "closed and opened") d.open();
  await d.settle();
  d.setOnline(() => true);
  d.sendContext.online = () => d.alive();
  for (let i = 0; i < 4; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  return { page: paragraphs(w.server.doc("p")).join("|"), recovered: await d.recovered(), rows: (await d.rows()).length };
}

describe.each([false, true])("a body takes the place of unsent typing (strict: %s)", { timeout: 30_000 }, (strict) => {
  const recovered = { page: "Alpha line Mid line", recovered: "Mine ", rows: 0 };
  it.each(["Retry", "closed", "closed and opened", "killed"] as const)(
    "the repair's write fails twice, then %s: the typing is recovery text, once",
    async (then) => expect(await run(strict, then)).toEqual(recovered),
  );
  describe.each([
    { write: "the recovery text", fails: { recovery: 1 } },
    { write: "the page's next build", fails: { reload: 1 } },
  ])("the write of $write fails too", ({ fails }) => {
    it.each(["closed and opened", "killed"] as const)("then %s: the build after that makes it", async (then) =>
      expect(await run(strict, then, fails)).toEqual(recovered),
    );
    // On the older sources too, once the rows leave. The README, "Not yet supported", "A newer body an open session applies".
    it.fails("FAULT: then the page is closed, and the typing is on no device", async () => expect(await run(strict, "closed", fails)).toEqual(recovered));
  });
});
