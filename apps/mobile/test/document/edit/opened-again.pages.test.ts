import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { readStoredRows } from "../../../src/document/edit/moves";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

vi.setConfig({ testTimeout: 30_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Whole pages with unsent edits, which a browser changed too: left in each way a page can be left, and opened again. A read
 * is stored with its repair, so the page opened again ends as one that stayed open, except where the test says FAULT.
 * What a send merged into one row is in `merged-rows.pages.test.ts`.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const SERVERS = [
  ["a server with strict updates", true],
  ["a server without them", false],
] as const;
const WAYS = [
  "left open",
  "closed",
  "killed",
  "killed as the read is stored",
  "killed, and sent while closed",
  "killed as the read is stored, and sent while closed",
] as const;
type Way = (typeof WAYS)[number];

const fragmentOf = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FIELD);
const at = (lines: readonly string[], start: string) => lines.findIndex((line) => line.startsWith(start));
const textOf = (doc: Y.Doc, start: string) => (fragmentOf(doc).get(at(paragraphs(doc), start)) as Y.XmlElement).get(0) as Y.XmlText;
const typeAtEnd = (doc: Y.Doc, start: string, value: string) => textOf(doc, start).insert(textOf(doc, start).length, value);
/** Backspace at the start of the line that starts with `from`, or cut and paste. */
const join = (doc: Y.Doc, into: string, from: string) =>
  doc.transact(() => {
    typeAtEnd(doc, into, textOf(doc, from).toString());
    fragmentOf(doc).delete(at(paragraphs(doc), from), 1);
  });

/** Kills the app once its next write is stored. */
function killAfterWrite(launch: Launch) {
  const write = launch.replica.write.bind(launch.replica);
  let writes = 0;
  launch.replica.write = ((run: Parameters<typeof write>[0]) => {
    const result = write(run);
    if (++writes === 1) void result.then(launch.kill, launch.kill);
    return result;
  }) as typeof launch.replica.write;
}

/** A page open on the iPad, and a browser that has read it. */
async function start(lines: readonly string[], strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  const seed = new Y.Doc();
  writeContent(
    fragmentOf(seed),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  const line = (from: string) => pane.view!.blocks[at(pane.text(), from)]!.ref;
  const reads = async (launch: Launch) => {
    await w.time.advance(PROBE_INTERVAL);
    await launch.settle();
  };
  return {
    w,
    d,
    pane,
    web,
    reads,
    browser: (edit: (doc: Y.Doc) => void) => {
      const before = Y.encodeStateVector(web.doc);
      web.doc.transact(() => edit(web.doc));
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    },
    types: (text: string, start: string) => expect(pane.type(text, at(pane.text(), start)).status).toBe("applied"),
    joins: (from: string) => expect(pane.edit({ type: "joinBackward", at: { block: line(from), offset: 0 } }).status).toBe("applied"),
    splits: (from: string, offset: number) => expect(pane.edit({ type: "split", at: { block: line(from), offset } }).status).toBe("applied"),
    /** The person selects the line's text and deletes it, then takes the empty line with Backspace. */
    removes: (from: string) => {
      const block = line(from);
      const { length } = pane.text()[at(pane.text(), from)]!;
      expect(pane.edit({ type: "delete", range: { from: { block, offset: 0 }, to: { block, offset: length } } }).status).toBe("applied");
      expect(pane.edit({ type: "joinBackward", at: { block, offset: 0 } }).status).toBe("applied");
    },
    /** The page reads what the server has, is left this way, and opened again if that is part of it, with sends from then on (`online`). */
    async leaves(way: Way, online = true): Promise<{ now: Launch; pane?: TestPane }> {
      const asStored = way.startsWith("killed as");
      if (asStored) killAfterWrite(d);
      await reads(d);
      if (way === "left open") {
        d.sendContext.online = () => online;
        return { now: d, pane };
      }
      if (way === "closed") {
        pane.close();
        await d.settle();
      } else if (!asStored) d.kill();
      const now = way === "closed" ? d : await w.launch();
      now.sendContext.online = () => online;
      if (way.endsWith("sent while closed")) return { now };
      const again = now.open();
      await now.settle();
      return { now, pane: again };
    },
    /** Everything leaves the iPad and is read again. Returns the page on the server. */
    async finish(launch: Launch) {
      for (let i = 0; i < 4; i++) {
        launch.drafts.sender.resume();
        await launch.send();
        await reads(launch);
      }
      expect(await launch.rows()).toEqual([]);
      return paragraphs(w.server.doc("p"));
    },
  };
}
/** Every way, or those given, on both servers. */
const everywhere = <W extends Way>(ways: readonly W[]) => ways.flatMap((way) => SERVERS.map((server) => [way, ...server] as const));

/** The person joins "second" to "alpha", unsent, and a browser that has not read that changes the line too. */
describe("a line the person joined, unsent, that a browser changed too", () => {
  const cases: [string, (doc: Y.Doc) => void, string[]][] = [
    ["a browser joined it to the same line: it shows once", (doc) => join(doc, "alpha", "second"), ["alphasecond", "third"]],
    ["a browser joined it to another line: it shows there", (doc) => join(doc, "third", "second"), ["alpha", "thirdsecond"]],
    ["a browser typed into it: the word follows", (doc) => typeAtEnd(doc, "second", " theirs"), ["alphasecond theirs", "third"]],
    [
      "a browser deleted it: it stays deleted",
      (doc) => {
        fragmentOf(doc).delete(at(paragraphs(doc), "second"), 1);
        typeAtEnd(doc, "third", " later");
      },
      ["alpha", "third later"],
    ],
  ];
  const joined = async (strict: boolean) => {
    const page = await start(["alpha", "second", "third"], strict);
    page.d.sendContext.online = () => false;
    page.joins("second");
    await page.d.settle();
    return page;
  };
  it.each(cases.flatMap(([name, edit, lines]) => everywhere(WAYS).map(([way, server, strict]) => [name, way, server, strict, edit, lines] as const)))(
    "%s, on a page %s (%s)",
    async (_, way, __, strict, edit, lines) => {
      const { browser, leaves, finish } = await joined(strict);
      browser(edit);
      const { now, pane } = await leaves(way);
      if (pane) expect(pane.text()).toEqual(lines);
      expect(await finish(now)).toEqual(lines);
      if (pane) expect(pane.text()).toEqual(lines);
    },
  );

  it("the read is stored with its repair, in one write", async () => {
    const { w, d, browser, reads } = await joined(true);
    browser(cases[0]![1]);
    killAfterWrite(d);
    await reads(d);
    const rows = await (await w.launch()).replica.readSnapshot((tx) => readStoredRows(tx, "p"));
    expect(rows.map(({ origin, acknowledged }) => [origin, acknowledged])).toEqual([
      ["local", 0],
      ["remote", 1],
      ["local", 0],
    ]);
  });

  it.each(everywhere(["closed", "killed", "killed as the read is stored"]))(
    "a line both joined shows once at once on an iPad that is offline when the page is opened again, on a page %s (%s)",
    async (way, _, strict) => {
      const { w, d, pane, browser, reads, finish } = await joined(strict);
      browser((doc) => join(doc, "alpha", "second"));
      if (way === "killed as the read is stored") killAfterWrite(d);
      await reads(d);
      if (way === "closed") {
        pane.close();
        await d.settle();
      } else if (way === "killed") d.kill();
      w.fault.snapshot = w.fault.changes = w.fault.send = () => new ConnectionError("offline", { delivery: "unsent" });
      const now = way === "closed" ? d : await w.launch();
      now.sendContext.online = () => false;
      const again = now.open();
      await now.settle();
      expect(again.text()).toEqual(["alphasecond", "third"]);
      w.fault.snapshot = w.fault.changes = w.fault.send = undefined;
      now.sendContext.online = () => true;
      expect(await finish(now)).toEqual(["alphasecond", "third"]);
      expect(again.text()).toEqual(["alphasecond", "third"]);
    },
  );

  it.each(SERVERS)("a line both joined shows once when the page was downloaded again before it was opened (%s)", async (_, strict) => {
    const { w, d, browser, reads, finish } = await joined(strict);
    browser((doc) => join(doc, "alpha", "second"));
    killAfterWrite(d);
    await reads(d);
    const now = await w.launch();
    now.sendContext.online = () => false;
    browser((doc) => typeAtEnd(doc, "third", " later"));
    await now.download();
    now.sendContext.online = () => true;
    now.open();
    await now.settle();
    expect(await finish(now)).toEqual(["alphasecond", "third later"]);
  });

  // The repair copies the browser's word behind the person's copy. The browser, which has read none of it, then moves the line.
  it.each(everywhere(["left open", "closed", "killed"]))(
    "what a browser typed into it shows once when the browser then moves the line, on a page %s (%s)",
    async (way, _, strict) => {
      const { browser, leaves, finish } = await joined(strict);
      browser((doc) => typeAtEnd(doc, "second", " theirs"));
      const { now, pane } = await leaves(way, false);
      expect(pane!.text()).toEqual(["alphasecond theirs", "third"]);
      browser((doc) => join(doc, "third", "second"));
      now.sendContext.online = () => true;
      expect(await finish(now)).toEqual(["alpha", "thirdsecond theirs"]);
    },
  );
});

/** The stored read brings the deletion of the line the person moved, and it is the person's own. */
describe("the server takes a row and its reply is lost, and a read brings what someone typed elsewhere", () => {
  const cases = (["join", "enter"] as const).flatMap((edit) => everywhere(WAYS).map((where) => [edit, ...where] as const));
  it.each(cases)("the text of the %s stays, on a page %s (%s)", async (edit, way, _, strict) => {
    const { w, d, joins, splits, browser, leaves, finish } = await start(["alpha", "second", "third"], strict);
    if (edit === "join") joins("second");
    else splits("second", 3);
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    const lines = edit === "join" ? ["alphasecond"] : ["alpha", "sec", "ond"];
    expect(paragraphs(w.server.doc("p"))).toEqual([...lines, "third"]);
    browser((doc) => typeAtEnd(doc, "third", " theirs"));
    const { now, pane } = await leaves(way);
    if (pane) expect(pane.text()).toEqual([...lines, "third theirs"]);
    w.fault.send = undefined;
    expect(await finish(now)).toEqual([...lines, "third theirs"]);
    if (pane) expect(pane.text()).toEqual([...lines, "third theirs"]);
  });

  it("the text of the join stays on a page that is built again while it is open, although it had read the server before", async () => {
    const { w, d, pane, joins, browser, reads, finish } = await start(["alpha", "second", "third"], true);
    joins("second");
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    browser((doc) => typeAtEnd(doc, "third", " theirs"));
    await reads(d);
    // The iPad is offline: nothing is sent, and the page reads nothing.
    d.sendContext.online = () => false;
    w.fault.changes = w.fault.snapshot = () => refuse(500, "internal");
    // Without its head the page is built again from its rows.
    const seen: string[] = [];
    d.sessions.session("p")!.subscribe(({ status }) => seen.push(status));
    await d.replica.write((tx) => tx.run({ table: "document_heads", key: "p" }, "DELETE FROM document_heads WHERE page_id = 'p'"));
    await d.settle();
    expect(seen).toContain("loading");
    expect(pane.text()).toEqual(["alphasecond", "third theirs"]);
    w.fault.send = w.fault.changes = w.fault.snapshot = undefined;
    d.sendContext.online = () => true;
    expect(await finish(d)).toEqual(["alphasecond", "third theirs"]);
  });
});

/**
 * Offline, the person deletes a line. A browser that has not read that joins it, and lines that nobody deleted, together.
 * What the browser moved is kept when the tracker sees the move while this document still has the line; not where the
 * person's deletion comes first, as on a page that stays open.
 */
describe("lines that a browser joined with lines the person had deleted, unsent", () => {
  type Page = Awaited<ReturnType<typeof start>>;
  type Case = { lines: string[]; person: (page: Page) => void; browser: (doc: Y.Doc) => void; keeps: string[]; without: string[] };
  const typing = "the person's own typing in another line that the browser moved";
  const line = "a line that nobody deleted";
  const cases: Record<string, Case> = {
    [typing]: {
      lines: ["title", "alpha", "bravo", "charlie"],
      person: ({ types, removes }) => {
        types(" typed here", "bravo");
        removes("alpha");
      },
      browser: (doc) => {
        join(doc, "charlie", "alpha");
        join(doc, "charlie", "bravo");
      },
      keeps: ["bravo", "typed here"],
      without: ["title", "charliealphabravo"],
    },
    [line]: {
      lines: ["title", "alpha", "bravo", "charlie", "delta"],
      person: ({ removes }) => {
        removes("alpha");
        removes("charlie");
      },
      browser: (doc) => {
        join(doc, "bravo", "charlie");
        join(doc, "alpha", "bravo");
      },
      keeps: ["bravo", "delta"],
      without: ["title", "delta"],
    },
    "every line of the page": {
      lines: ["title", "alpha", "bravo", "charlie", "delta"],
      person: ({ removes, joins }) => {
        removes("alpha");
        removes("charlie");
        joins("delta");
      },
      browser: (doc) => {
        join(doc, "charlie", "delta");
        join(doc, "bravo", "charlie");
        join(doc, "alpha", "bravo");
      },
      keeps: ["bravo", "delta"],
      without: [],
    },
  };
  const ends = async (name: string, way: Way, strict: boolean) => {
    const { lines, person, browser } = cases[name]!;
    const page = await start(lines, strict);
    page.d.sendContext.online = () => false;
    person(page);
    await page.d.settle();
    page.browser(browser);
    const { now } = await page.leaves(way);
    return { end: await page.finish(now), recovered: (await now.recovered()) ?? "" };
  };
  /** With strict updates, the typing on a page left open is recovery text. */
  const faults: (readonly [string, Way, string, boolean])[] = [
    [line, "left open", ...SERVERS[0]],
    [typing, "left open", ...SERVERS[1]],
    [line, "left open", ...SERVERS[1]],
    [typing, "killed, and sent while closed", ...SERVERS[1]],
    [line, "killed, and sent while closed", ...SERVERS[1]],
    [typing, "killed as the read is stored, and sent while closed", ...SERVERS[1]],
    [line, "killed as the read is stored, and sent while closed", ...SERVERS[1]],
  ];
  const rest = Object.keys(cases)
    .flatMap((name) => everywhere(WAYS).map((where) => [name, ...where] as const))
    .filter(([name, way, server]) => !faults.some((fault) => fault[0] === name && fault[1] === way && fault[2] === server));
  const keeps = async (name: string, way: Way, _: string, strict: boolean) => {
    const { end, recovered } = await ends(name, way, strict);
    for (const text of cases[name]!.keeps) expect(end.join("|") + recovered).toContain(text);
  };
  it.each(rest)("%s stays, on a page %s (%s)", keeps);
  it.fails.each(faults)("FAULT: %s stays, on a page %s (%s)", keeps);
  it.each(faults)("%s goes today, on a page %s (%s)", async (name, way, _, strict) => {
    expect(await ends(name, way, strict)).toEqual({ end: cases[name]!.without, recovered: "" });
  });
});

/**
 * What the person joined, unsent, and a browser moved the other way or into a line the person had deleted. The page reads
 * that, repairs it and shows every line once. Then it is closed, or the app is killed, with the repair stored.
 */
describe("a page whose repair is stored, opened again", () => {
  type Page = Awaited<ReturnType<typeof start>>;
  const both = "two lines joined in both orders";
  const gone = "two lines moved into a line the person had deleted";
  const cases: Record<string, { lines: string[]; person: (page: Page) => void; browser: (doc: Y.Doc) => void }> = {
    [both]: {
      lines: ["Title", "alpha", "second", "Last"],
      person: ({ joins }) => joins("second"),
      browser: (doc) => join(doc, "second", "alpha"),
    },
    [gone]: {
      lines: ["Title", "gone", "alpha", "second", "Last"],
      person: ({ removes, joins }) => {
        removes("gone");
        joins("second");
      },
      browser: (doc) => {
        join(doc, "gone", "alpha");
        join(doc, "gone", "second");
      },
    },
  };
  const ends = async (name: string, way: Way, strict: boolean) => {
    const { lines, person, browser } = cases[name]!;
    const page = await start(lines, strict);
    page.d.sendContext.online = () => false;
    person(page);
    await page.d.settle();
    page.browser(browser);
    const { now } = await page.leaves(way);
    // The first pane, when the page was left: what the person saw.
    const words = ["Title", "alpha", "second", "Last"];
    const times = (text: string) => words.map((word) => text.split(word).length - 1);
    expect(times(page.pane.text().join("|"))).toEqual([1, 1, 1, 1]);
    return times((await page.finish(now)).join("|"));
  };
  const again = ["closed", "killed", "killed as the read is stored"] as const;
  const rest = [
    ...everywhere(["left open", ...again]).map((where) => [both, ...where] as const),
    ...everywhere(["left open"]).map((where) => [gone, ...where] as const),
  ];
  const faults = everywhere(again).map((where) => [gone, ...where] as const);
  it.each(rest)("%s show once, on a page %s (%s)", async (name, way, _, strict) => {
    expect(await ends(name, way, strict)).toEqual([1, 1, 1, 1]);
  });
  it.fails.each(faults)("FAULT: %s show once, on a page %s (%s)", async (name, way, _, strict) => {
    expect(await ends(name, way, strict)).toEqual([1, 1, 1, 1]);
  });
  it.each(faults)("%s: the one the person joined shows twice today, for everyone, on a page %s (%s)", async (name, way, _, strict) => {
    expect(await ends(name, way, strict)).toEqual([1, 1, 2, 1]);
  });
});

/**
 * The person joins a line, and the reply is lost. A browser joins the result to another line, and the page reads that. The
 * server is then put back to a backup in which the first line still stands, and somebody types behind it. Opened again, the
 * page loses that word by the records of its rows (the README, "Not yet supported"); comparing text kept it.
 */
describe("a line that the person and then a browser joined, which a restored server has again and someone types into", () => {
  async function ends(way: Way) {
    const { w, d, web, joins, browser, leaves, finish } = await start(["Title", "alpha", "bravo", "charlie", "delta"], true);
    const other = author();
    cleanup.push(async () => other.destroy());
    const backup = w.server.snapshot("p").update;
    other.receive(backup);
    joins("bravo");
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    web.receive(w.server.snapshot("p").update);
    w.fault.send = () => refuse(500, "internal");
    browser((doc) => join(doc, "charlie", "alphabravo"));
    const { now, pane } = await leaves(way);
    expect(pane?.text()).toEqual(["Title", "charliealphabravo", "delta"]);
    w.server.restore("p", backup);
    w.server.receipts.clear();
    typeAtEnd(other.doc, "bravo", " theirs");
    w.server.web("p", Y.encodeStateAsUpdate(other.doc));
    expect(paragraphs(w.server.doc("p"))).toEqual(["Title", "alpha", "bravo theirs", "charlie", "delta"]);
    w.fault.send = undefined;
    return finish(now);
  }
  const again = ["closed", "killed", "killed as the read is stored"] as const;
  it("the word typed there stays, on a page left open", async () => {
    expect((await ends("left open")).join("|")).toContain("theirs");
  });
  it.fails.each(again)("FAULT: the word typed there stays, on a page %s", async (way) => {
    expect((await ends(way)).join("|")).toContain("theirs");
  });
  it.each(again)("the word typed there is gone today, on a page %s", async (way) => {
    expect(await ends(way)).toEqual(["Title", "alphabravo", "charlie", "delta"]);
  });
});

/**
 * The person presses Enter in a line, and the reply is lost. The server goes back to a backup. What the iPad then sends first
 * deletes the end of the line at its first place, before the new line is there again. The deletion is the page's own, and the
 * new line is the only copy.
 */
describe("a line the person split, on a server that goes back to a backup", () => {
  /** The browser wrote the line, and the backup is older. The person's rows need it, so the iPad gives it back in a row before them. */
  async function goesBack(way: Way) {
    const { w, d, web, types, splits, browser, reads, leaves, finish } = await start(["Title", "delta"], true);
    const backup = w.server.snapshot("p").update;
    const send = async (launch: Launch) => {
      launch.drafts.sender.resume();
      await launch.send();
    };
    browser((doc) => {
      const line = new Y.XmlElement("paragraph");
      line.insert(0, [new Y.XmlText("alpha bravo")]);
      fragmentOf(doc).insert(1, [line]);
    });
    await reads(d);
    w.fault.send = () => "lose";
    types(" typed", "alpha");
    await d.settle();
    await send(d);
    splits("alpha", 6);
    await d.settle();
    await send(d);
    web.receive(w.server.snapshot("p").update);
    browser((doc) => typeAtEnd(doc, "delta", " theirs"));
    const { now, pane } = await leaves(way);
    const shown = ["Title", "alpha ", "bravo typed", "delta theirs"];
    expect(pane?.text()).toEqual(shown);
    w.server.restore("p", backup);
    w.server.receipts.clear();
    await now.settle();
    for (let i = 0; i < 2; i++) {
      await send(now);
      await reads(now);
    }
    w.fault.send = undefined;
    return { shown, lines: await finish(now) };
  }

  /** The backup has the line. The server takes the person's row again and goes back once more, and the next row carries the deletion. */
  async function goesBackTwice(way: Way) {
    const { w, d, web, splits, browser, reads, leaves, finish } = await start(["Title", "alpha bravo", "charlie", "delta"], true);
    const backup = w.server.snapshot("p").update;
    const back = () => {
      w.server.restore("p", backup);
      w.server.receipts.clear();
    };
    splits("alpha", 6);
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    web.receive(w.server.snapshot("p").update);
    w.fault.send = () => refuse(500, "internal");
    browser((doc) => typeAtEnd(doc, "delta", " theirs"));
    const { now, pane } = await leaves(way);
    const shown = ["Title", "alpha ", "bravo", "charlie", "delta theirs"];
    expect(pane?.text()).toEqual(shown);
    back();
    let sends = 0;
    w.fault.send = () => (sends++ ? refuse(500, "internal") : undefined);
    now.drafts.sender.resume();
    await now.send();
    await reads(now);
    back();
    w.fault.send = undefined;
    return { shown, lines: await finish(now) };
  }

  const ways = ["left open", "closed", "killed", "killed as the read is stored"] as const;
  it.each(ways.flatMap((way) => [["once", way, goesBack] as const, ["twice", way, goesBackTwice] as const]))(
    "its text stays when that happens %s, on a page %s",
    async (_, way, run) => {
      const { shown, lines } = await run(way);
      expect(lines).toEqual(shown);
    },
  );
});
