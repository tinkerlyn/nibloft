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
 * Whole pages left in each way a page can be left, and opened again (the README, "How a page is opened again").
 * `opened-again.test.ts` has the order of the rows itself and the shortest case of each kind; what is there is not here.
 * Each FAULT fails at its last expectation: the test beside it shows that everything before it happens, and how it ends.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const SERVERS = [
  ["a server with strict updates", true],
  ["a server without them", false],
] as const;
type Way = "left open" | "closed" | "killed" | "killed before its repair" | "killed, and sent while closed" | "killed before its repair, and sent while closed";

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

/** Kills the app once its `count`th write from now on is stored. */
function killAfter(launch: Launch, count: number) {
  const write = launch.replica.write.bind(launch.replica);
  let writes = 0;
  launch.replica.write = ((run: Parameters<typeof write>[0]) => {
    const result = write(run);
    if (++writes === count) void result.then(launch.kill, launch.kill);
    return result;
  }) as typeof launch.replica.write;
}

/** A page open on the iPad, and a browser that has read it. `browserFirst`: of two texts put in at one place, the browser's stands first. */
async function start(lines: readonly string[], strict: boolean, browserFirst = false) {
  let ids = 1000;
  const w = await world(cleanup, undefined, browserFirst ? { strict, clientIds: () => ++ids } : { strict });
  const seed = new Y.Doc();
  writeContent(
    fragmentOf(seed),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const web = author(browserFirst ? 1 : undefined);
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
      if (way.startsWith("killed before")) killAfter(d, 1);
      await reads(d);
      if (way === "left open") {
        d.sendContext.online = () => online;
        return { now: d, pane };
      }
      if (way === "closed") {
        pane.close();
        await d.settle();
      } else if (!way.startsWith("killed before")) d.kill();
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

/** The stored read brings the deletion of the line the person moved, and it is the person's own. */
describe("the server takes a row and its reply is lost, and a read brings what someone typed elsewhere", () => {
  const cases = SERVERS.flatMap(
    ([server, strict]) =>
      (["join", "enter"] as const).flatMap((edit) =>
        (["left open", "closed", "killed", "killed, and sent while closed"] as const).map((way) => [edit, way, server, strict] as const),
      ),
    // The page opened again on a server without strict updates is in `opened-again.test.ts`.
  ).filter(([, way, , strict]) => strict || (way !== "closed" && way !== "killed"));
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
  /** `main` loses these too. With strict updates, the typing on a page left open is recovery text. */
  const faults: (readonly [string, Way, string, boolean])[] = [
    [line, "left open", ...SERVERS[0]],
    [typing, "left open", ...SERVERS[1]],
    [line, "left open", ...SERVERS[1]],
    [typing, "killed before its repair, and sent while closed", ...SERVERS[1]],
    [line, "killed before its repair, and sent while closed", ...SERVERS[1]],
  ];
  const ways = ["left open", "closed", "killed", "killed before its repair", "killed before its repair, and sent while closed"] as const;
  const rest = Object.keys(cases)
    .flatMap((name) => ways.flatMap((way) => SERVERS.map((server) => [name, way, ...server] as const)))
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

describe("a line that the person and a browser both joined", () => {
  const joinedTwice = (doc: Y.Doc) => join(doc, "alpha", "second");

  // Closed and killed on a server without strict updates is in `opened-again.test.ts`.
  it.each([
    ["left open", ...SERVERS[0]],
    ["left open", ...SERVERS[1]],
    ["closed", ...SERVERS[0]],
    ["killed", ...SERVERS[0]],
  ] as const)("shows once when the person joined it while the read was being stored, on a page %s then (%s)", async (way, _, strict) => {
    const { w, d, joins, pane, browser, reads, finish } = await start(["alpha", "second", "third"], strict);
    d.sendContext.online = () => false;
    browser(joinedTwice);
    const write = d.replica.write.bind(d.replica);
    let writes = 0;
    d.replica.write = ((run: Parameters<typeof write>[0]) => {
      const result = write(run);
      // The read is on its way to the disk and the page still shows the line. The next write is the row of the join.
      if (++writes === 1) joins("second");
      else if (writes === 2 && way === "killed") void result.then(d.kill, d.kill);
      return result;
    }) as typeof d.replica.write;
    await reads(d);
    if (way === "closed") {
      pane.close();
      await d.settle();
    }
    const now = way === "killed" ? await w.launch() : d;
    const rows = await now.replica.readSnapshot((tx) => readStoredRows(tx, "p"));
    expect(rows.map(({ origin }) => origin).slice(0, 2)).toEqual(["remote", "local"]);
    now.sendContext.online = () => true;
    if (way !== "left open") now.open();
    await now.settle();
    expect(await finish(now)).toEqual(["alphasecond", "third"]);
  });

  it.each(SERVERS)(
    "shows twice on an iPad that is offline when the page is opened again, and once for everyone after its first read (%s)",
    async (_, strict) => {
      const { w, d, joins, browser, reads, finish } = await start(["alpha", "second", "third"], strict);
      d.sendContext.online = () => false;
      joins("second");
      await d.settle();
      browser(joinedTwice);
      killAfter(d, 1);
      await reads(d);
      w.fault.snapshot = w.fault.changes = w.fault.send = () => new ConnectionError("offline", { delivery: "unsent" });
      const now = await w.launch();
      now.sendContext.online = () => false;
      const pane = now.open();
      await now.settle();
      expect(pane.text()).toEqual(["alphasecondsecond", "third"]);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alphasecond", "third"]);
      w.fault.snapshot = w.fault.changes = w.fault.send = undefined;
      now.sendContext.online = () => true;
      await reads(now);
      expect(pane.text()).toEqual(["alphasecond", "third"]);
      expect(await finish(now)).toEqual(["alphasecond", "third"]);
    },
  );

  /** The app is killed between the read and the row of its repair; `fresh`: the page is downloaded again before it opens. */
  const downloaded = async (fresh: boolean, strict: boolean) => {
    const { w, d, joins, browser, reads, finish } = await start(["alpha", "second", "third"], strict);
    d.sendContext.online = () => false;
    joins("second");
    await d.settle();
    browser(joinedTwice);
    killAfter(d, 1);
    await reads(d);
    const now = await w.launch();
    now.sendContext.online = () => false;
    if (fresh) {
      browser((doc) => typeAtEnd(doc, "third", " later"));
      await now.download();
    }
    now.sendContext.online = () => true;
    now.open();
    await now.settle();
    return finish(now);
  };
  it.each(SERVERS)("shows once when the app was killed between the read and its repair (%s)", async (_, strict) => {
    expect(await downloaded(false, strict)).toEqual(["alphasecond", "third"]);
  });
  it.fails.each(SERVERS)("FAULT: shows once when the page was downloaded again before it was opened (%s)", async (_, strict) => {
    expect((await downloaded(true, strict))[0]).toBe("alphasecond");
  });
  it.each(SERVERS)("shows twice today when the page was downloaded again before it was opened (%s)", async (_, strict) => {
    expect(await downloaded(true, strict)).toEqual(["alphasecondsecond", "third later"]);
  });
});

/**
 * The person and a browser both joined "second" to "alpha", and the page opened again shows it twice until its first read.
 * It takes edits before that, and the person takes one of the two away. The first read settles by what the server holds,
 * and does not look at whether the page still shows the other one.
 */
describe("a line shown twice on a page opened again, one of which the person deletes before the page's first read", () => {
  type Left = "killed between the read and its repair" | "killed after the repair" | "closed after the repair";
  type Copy = "the browser's" | "their own";
  /** `slow`: the iPad is online, and the answer to its first read is on its way. Otherwise it is offline. */
  const ends = async (left: Left, copy: Copy, slow: boolean, strict: boolean) => {
    const { w, d, joins, browser, reads, finish, pane: first } = await start(["alpha", "second", "third"], strict, true);
    d.sendContext.online = () => false;
    joins("second");
    await d.settle();
    browser((doc) => join(doc, "alpha", "second"));
    if (left === "killed between the read and its repair") killAfter(d, 1);
    await reads(d);
    if (left === "closed after the repair") {
      first.close();
      await d.settle();
    } else if (left === "killed after the repair") d.kill();
    const now = left === "closed after the repair" ? d : await w.launch();
    now.sendContext.online = () => slow;
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const { wire } = now.sessions["options"];
    const { changes, snapshot } = wire;
    if (slow) {
      wire.changes = (...args) => answered.then(() => changes(...args));
      wire.snapshot = (...args) => answered.then(() => snapshot(...args));
    } else w.fault.snapshot = w.fault.changes = w.fault.send = () => new ConnectionError("offline", { delivery: "unsent" });
    const pane = now.open();
    for (let i = 0; i < 40 && !pane.text().length; i++) await w.time.quiet();
    const opened = pane.text();
    // The browser's stands first.
    const from = copy === "the browser's" ? 5 : 11;
    if (opened[0] === "alphasecondsecond") expect(pane.remove(0, from, from + 6).status).toBe("applied");
    await w.time.quiet();
    const tidied = pane.text();
    answer();
    w.fault.snapshot = w.fault.changes = w.fault.send = undefined;
    now.sendContext.online = () => true;
    await now.settle();
    return { opened, tidied, end: await finish(now), recovered: (await now.recovered()) ?? "" };
  };
  const whens = [
    ["offline", false],
    ["waiting for the answer to its first read", true],
  ] as const;
  const cases = whens.flatMap((when) => SERVERS.map((server) => [...when, ...server] as const));
  it.fails.each(cases)(
    "FAULT: the other one stays when they delete the browser's on a page %s, after a kill between the read and its repair (%s, %s)",
    async (_, slow, __, strict) => {
      expect((await ends("killed between the read and its repair", "the browser's", slow, strict)).end).toEqual(["alphasecond", "third"]);
    },
  );
  it.each(cases)(
    "the other one goes today, for everyone, when they delete the browser's on a page %s, after a kill between the read and its repair (%s, %s)",
    async (_, slow, __, strict) => {
      expect(await ends("killed between the read and its repair", "the browser's", slow, strict)).toEqual({
        opened: ["alphasecondsecond", "third"],
        tidied: ["alphasecond", "third"],
        end: ["alpha", "third"],
        recovered: "",
      });
    },
  );
  it.each(cases)(
    "the other one stays when they delete their own on a page %s, after a kill between the read and its repair (%s, %s)",
    async (_, slow, __, strict) => {
      expect((await ends("killed between the read and its repair", "their own", slow, strict)).end).toEqual(["alphasecond", "third"]);
    },
  );
  it.each(["killed after the repair", "closed after the repair"] as const)("the page shows it once, and keeps it, when it was %s", async (left) => {
    expect(await ends(left, "the browser's", false, true)).toMatchObject({ opened: ["alphasecond", "third"], end: ["alphasecond", "third"] });
  });
});

/**
 * The person joins "second" to "alpha", and a browser types into it. The repair copies that behind the person's copy, in a
 * row of its own. Then the browser, which has read none of it, joins the line elsewhere.
 */
describe("what a browser typed into a line the person had joined, when the browser then moves the line", () => {
  const ends = async (way: Way, strict: boolean) => {
    const { d, joins, browser, leaves, finish } = await start(["alpha", "second", "third"], strict);
    d.sendContext.online = () => false;
    joins("second");
    await d.settle();
    browser((doc) => typeAtEnd(doc, "second", " theirs"));
    const { now, pane } = await leaves(way, false);
    expect(pane!.text()).toEqual(["alphasecond theirs", "third"]);
    browser((doc) => join(doc, "third", "second"));
    now.sendContext.online = () => true;
    return finish(now);
  };
  it.each(SERVERS)("shows once on a page left open (%s)", async (_, strict) => {
    expect(await ends("left open", strict)).toEqual(["alpha", "thirdsecond theirs"]);
  });
  const again = (["closed", "killed"] as const).flatMap((way) => SERVERS.map((server) => [way, ...server] as const));
  it.fails.each(again)("FAULT: shows once on a page %s after the repair and opened again (%s)", async (way, _, strict) => {
    expect(await ends(way, strict)).toEqual(["alpha", "thirdsecond theirs"]);
  });
  it.each(again)("shows twice today on a page %s after the repair and opened again (%s)", async (way, _, strict) => {
    expect(await ends(way, strict)).toEqual(["alpha theirs", "thirdsecond theirs"]);
  });
});

/**
 * The person types a word in one line and deletes another line that has the same word: they write it again instead of cutting
 * and pasting. Before the first send the two become one row. The open page saw two edits; the page opened again replays one, in
 * which the tracker takes the typed word for a copy of the deleted one, and settles it like a line the person had moved.
 */
describe("a word the person typed that a line they deleted has too, when a send fails and the page is opened again", () => {
  const ends = async (typed: string, line: string, theirs: "moves" | "deletes", way: Way, fails: boolean, strict: boolean) => {
    const { w, d, types, removes, browser, leaves, finish } = await start(["Title", "Shopping", line, "Last"], strict);
    d.sendContext.online = () => false;
    types(typed, "Shopping");
    removes(line);
    types(" x", "Title");
    await d.settle();
    expect((await d.rows()).length).toBeGreaterThan(1);
    if (fails) {
      d.sendContext.online = () => true;
      w.fault.send = () => refuse(500, "internal");
      await d.send();
      expect(await d.rows()).toHaveLength(1);
    }
    browser((doc) => {
      if (theirs === "moves") typeAtEnd(doc, "Last", ` ${line}`);
      fragmentOf(doc).delete(at(paragraphs(doc), line), 1);
    });
    const { now } = await leaves(way, false);
    now.sendContext.online = () => true;
    w.fault.send = undefined;
    const end = await finish(now);
    expect(await now.recovered()).toBeUndefined();
    return end;
  };
  const words = [
    [" milk", "milk", ""],
    [" tomorrow morning", "in the morning", "omorrow"],
  ] as const;
  const again = (["closed", "killed"] as const).flatMap((way) => SERVERS.map((server) => [way, ...server] as const));
  const cases = (["moves", "deletes"] as const).flatMap((theirs) =>
    words.flatMap(([typed, line, rest]) => again.map(([way, server, strict]) => [typed, line, theirs, way, server, strict, rest] as const)),
  );
  const whole = (typed: string, line: string, theirs: "moves" | "deletes") => ["Title x", `Shopping${typed}`, theirs === "moves" ? `Last ${line}` : "Last"];
  it.each(cases)(
    '"%s" stays without a failed send, when they deleted "%s" and a browser %s it, on a page %s (%s)',
    async (typed, line, theirs, way, _, strict) => {
      expect(await ends(typed, line, theirs, way, false, strict)).toEqual(whole(typed, line, theirs));
    },
  );
  it.each(cases.filter(([, , , way, , strict]) => way === "closed" && strict))(
    '"%s" stays on a page left open, when they deleted "%s" and a browser %s it',
    async (typed, line, theirs) => {
      expect(await ends(typed, line, theirs, "left open", true, true)).toEqual(whole(typed, line, theirs));
    },
  );
  // Where the browser deletes the line, `main` loses the word too. Where it moves the line, `main` keeps it.
  it.fails.each(cases)('FAULT: "%s" stays, when they deleted "%s" and a browser %s it, on a page %s (%s)', async (typed, line, theirs, way, _, strict) => {
    expect(await ends(typed, line, theirs, way, true, strict)).toEqual(whole(typed, line, theirs));
  });
  it.each(cases)(
    '"%s" goes today, all or in part, when they deleted "%s" and a browser %s it, on a page %s (%s)',
    async (typed, line, theirs, way, _, strict, rest) => {
      const [title, shopping, last] = whole(rest, line, theirs);
      expect((await ends(typed, line, theirs, way, true, strict)).map((text) => text.trimEnd())).toEqual([title, shopping, last]);
    },
  );
});

/**
 * The person joins "third" to "second", and the reply to that is lost; then they join the line to "alpha". After signing in
 * again both joins are rows the server has not been offered, and a send merges them. Replayed as one edit, "third" was copied
 * once, from its first place to its last. The server has deleted that first place, as the iPad's own first join did it, and
 * shows a copy, the first join's: the tracker takes both for another replica's move, and settles the last copy.
 */
describe("a line the person joined twice, the first time with a lost reply, once a send has merged both joins", () => {
  const ends = async (theirs: "types elsewhere" | "does nothing", merged: boolean, left: "killed" | "closed", strict: boolean) => {
    const { w, d, pane, joins, browser, reads, finish } = await start(["Title", "alpha", "second", "third", "Last"], strict);
    joins("third");
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["Title", "alpha", "secondthird", "Last"]);
    w.fault.send = () => refuse(500, "internal");
    joins("second");
    await d.settle();
    if (theirs === "types elsewhere") browser((doc) => typeAtEnd(doc, "Last", " theirs"));
    await reads(d);
    const shown = pane.text();
    expect(shown).toEqual(["Title", "alphasecondthird", theirs === "types elsewhere" ? "Last theirs" : "Last"]);
    d.kill();
    let now = await w.launch();
    if (merged) await now.publish({ session: "session-2" });
    const again = now.open();
    await now.settle();
    await now.send();
    expect((await now.rows()).length === 1).toBe(merged);
    if (left === "killed") {
      now.kill();
      now = await w.launch();
    } else {
      again.close();
      await now.settle();
    }
    now.open();
    await now.settle();
    w.fault.send = undefined;
    const end = await finish(now);
    expect(await now.recovered()).toBeUndefined();
    return { shown, end };
  };
  const cases = (["types elsewhere", "does nothing"] as const).flatMap((theirs) =>
    (["closed", "killed"] as const).flatMap((left) => SERVERS.map(([server, strict]) => [theirs, left, server, strict] as const)),
  );
  it.each(cases)("stays while the joins are two rows, when a browser %s and the page is %s and opened again (%s)", async (theirs, left, _, strict) => {
    const { shown, end } = await ends(theirs, false, left, strict);
    expect(end).toEqual(shown);
  });
  // Where a browser does nothing, `main` loses the line too. Where it types elsewhere, `main` keeps it.
  it.fails.each(cases)("FAULT: stays when a browser %s and the page is %s and opened again (%s)", async (theirs, left, _, strict) => {
    const { shown, end } = await ends(theirs, true, left, strict);
    expect(end).toEqual(shown);
  });
  it.each(cases)("goes today when a browser %s and the page is %s and opened again (%s)", async (theirs, left, _, strict) => {
    const { shown, end } = await ends(theirs, true, left, strict);
    expect(end).toEqual(shown.map((line) => line.replace("third", "")));
  });
});

/**
 * The person joins a line, and the reply is lost. A browser joins the result to another line, and the page reads that. The server
 * is then put back to a backup in which the first line still stands, and somebody types behind it. A page that stayed open knows
 * where the browser had put the line, and brings the word there. The second build tells the page of the person's own copy, which
 * went with the browser's join, and hides that place.
 */
describe("a line that the person and then a browser joined, which a restored server has again and someone types into", () => {
  async function typesInto(way: Way) {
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
    const lines = await finish(now);
    return { lines, recovered: await now.recovered() };
  }

  it.fails.each(["closed", "killed", "killed before its repair"] as const)("FAULT: the word typed there stays, on a page %s and opened again", async (way) => {
    expect((await typesInto(way)).lines.join()).toContain("theirs");
  });

  it.each(["closed", "killed", "killed before its repair"] as const)(
    "the word typed there is gone for everyone, on a page %s and opened again",
    async (way) => {
      expect(await typesInto(way)).toEqual({ lines: ["Title", "alphabravo", "charlie", "delta"], recovered: undefined });
    },
  );

  it("the word typed there stays on a page left open", async () => {
    expect((await typesInto("left open")).lines).toEqual(["Title", "alphabravo", "charliealphabravo theirs", "delta"]);
  });
});

/**
 * The person presses Enter in a line, and the reply is lost. The server goes back to a backup. What the iPad then sends first
 * deletes the end of the line at its first place, before the new line is there again. The page takes that deletion for another
 * replica's, though it is its own, and settles the new line, the only copy.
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
    const lines = await finish(now);
    return { shown, lines, gone: "alpha ", recovered: await now.recovered() };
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
    const lines = await finish(now);
    return { shown, lines, gone: "bravo", recovered: await now.recovered() };
  }

  const cases = [
    ["once", "closed", goesBack],
    ["twice", "closed", goesBackTwice],
    ["twice", "killed", goesBackTwice],
    ["twice", "killed before its repair", goesBackTwice],
  ] as const;
  // On `main` it stays on these.
  it.fails.each(cases)("FAULT: its text stays when that happens %s, on a page %s and opened again", async (_, way, run) => {
    const { shown, lines } = await run(way);
    expect(lines).toEqual(shown);
  });

  const open = [
    ["once", "left open", goesBack],
    ["twice", "left open", goesBackTwice],
  ] as const;
  // `main` does the same here.
  it.fails.each(open)("FAULT: its text stays when that happens %s, on a page %s", async (_, way, run) => {
    const { shown, lines } = await run(way);
    expect(lines).toEqual(shown);
  });

  it.each([...cases, ...open])("its text is gone for everyone when that happens %s (a page %s)", async (_, way, run) => {
    const { shown, lines, gone, recovered } = await run(way);
    expect(lines).toEqual(shown.map((line) => (line === gone ? "" : line)));
    expect(recovered).toBeUndefined();
  });
});
