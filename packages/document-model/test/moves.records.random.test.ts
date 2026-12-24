import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, MoveTracker, writtenBy, type CopyRange, type EditIntent, type UnitRange } from "../src/index";
import { base, field } from "./moves-fixture";
import { flat, isText, random, range, type Pick } from "./written-fixture";

vi.setConfig({ testTimeout: 600_000 });

/**
 * One page opened twice, its own rows replayed by what their edits said they wrote and by comparing text (`replay`), and
 * then read, repaired and sent the same way. A device edits it offline, a browser meanwhile and afterwards.
 *
 * Where nobody deletes, every character has to end on the page once, so each opening can be judged: records may not leave
 * more characters missing or shown twice than text does. Two kinds of pages: every letter typed is another one, and letters
 * the page holds elsewhere too. With deletions a wrong match can keep what the person deleted, so those runs only count.
 *
 * In these pages a row is forgotten once it left. In a third kind (`kept`) the device keeps it until a read's page holds
 * it, as the app does, and the reply to a send can be lost; it undoes and redoes more, also what a browser has read, and
 * every letter on the page is another one: records may lose none and show none twice that text does not.
 *
 * MOVES_RECORDS_SEEDS and MOVES_RECORDS_FIRST_SEED choose the seeds of each kind (default 400 from 1); setting the number
 * also prints what differed, and in which seeds. MOVES_RECORDS_SHOW=<seed> prints one seed.
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const { MOVES_RECORDS_SEEDS: COUNT, MOVES_RECORDS_FIRST_SEED: FIRST, MOVES_RECORDS_SHOW: SHOW } = env;
const FROM = Number(SHOW ?? FIRST ?? 1);
const SEEDS = SHOW ? 1 : Number(COUNT ?? 400);

type Kind = { equal: boolean; deletes: boolean; kept: boolean };
/** `sent`: which send it left with first. `acknowledged`: the server said it took it. The device keeps it until a read's page covers it. */
type Row = { bytes: Uint8Array; typed: UnitRange[]; copies: CopyRange[]; gone: CopyRange[]; complete: boolean; sent?: number; acknowledged?: boolean };

const UNIQUE = 0x4e00; // Letters nothing else on the page holds, from here on.
const deep = (node: unknown): string => {
  if (node instanceof Y.XmlText) return (node.toDelta() as { insert: unknown }[]).map(({ insert }) => (typeof insert === "string" ? insert : "")).join("");
  return node instanceof Y.XmlElement ? node.toArray().map(deep).join("") : "";
};
const lines = (doc: Y.Doc) => doc.getXmlFragment(field).toArray().map(deep);
const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
const tally = (text: readonly string[]) => {
  const counts = new Map<string, number>();
  for (const letter of text.join("")) counts.set(letter, (counts.get(letter) ?? 0) + 1);
  return counts;
};

/** One edit of the device's person; the log says which. */
function deviceEdit(model: ReturnType<typeof bindDocument>, history: Y.UndoManager, r: Pick, text: string, { deletes, kept }: Kind, log: string[]) {
  const texts = flat(model.project().blocks).filter(isText);
  const block = texts[r(texts.length || 1)];
  if (!block) return;
  const { ref, length } = block;
  const at = r(length + 1);
  const next = texts[texts.indexOf(block) + 1] ?? block;
  const kind = kept && !r(3) ? 19 + r(5) : deletes ? r(24) : [0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 19, 20, 21, 22, 23][r(20)]!;
  if (kind > 18) {
    history[kind > 21 ? "redo" : "undo"]();
    return void log.push(kind > 21 ? "redo" : "undo");
  }
  const intent = ((): EditIntent => {
    if (kind < 5) return { type: "replaceText", range: range(ref, at), text };
    if (kind < 8) return { type: "splitBlock", block: ref, offset: at };
    if (kind < 11) return { type: "backspaceAtBlockStart", block: ref };
    if (kind < 13) return { type: "joinBlocks", block: ref, next: next.ref };
    if (kind === 13) return { type: "replaceText", range: range(ref, at, Math.min(length, at + 3)), text: r(2) ? text : "" };
    if (kind === 14) return { type: "insertHardBreak", block: ref, offset: at };
    if (kind === 15) return { type: "convertToList", block: ref, listType: "bulletList" };
    if (kind === 16) return { type: "setBlockType", block: ref, blockType: r(2) ? "heading" : "paragraph" };
    if (kind === 17) return { type: "replaceText", range: range(ref, at, Math.min(length, at + 2)), text: "" };
    return { type: "deleteBlock", block: ref };
  })();
  const { ok } = model.apply(intent, model.project().revision);
  log.push(`${intent.type} ${texts.indexOf(block)}@${at}${"text" in intent ? ` ${JSON.stringify(intent.text)}` : ""}${ok ? "" : " (refused)"}`);
}

/** One edit in the browser, which writes a line it moves again. Returns what it typed. */
function browserEdit(doc: Y.Doc, r: Pick, text: string, deletes: boolean, log: string[]): string {
  const fragment = doc.getXmlFragment(field);
  const paragraphs = fragment.toArray().filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === "paragraph");
  if (!paragraphs.length) return "";
  const index = r(paragraphs.length);
  const paragraph = paragraphs[index]!;
  const textsOf = (node: Y.XmlElement) => node.toArray().filter((child): child is Y.XmlText => child instanceof Y.XmlText);
  const first = (node: Y.XmlElement) => {
    const found = textsOf(node)[0] ?? new Y.XmlText();
    if (!found.parent) node.insert(0, [found]);
    return found;
  };
  const place = (node: Y.XmlElement) => fragment.toArray().indexOf(node);
  let typed = "";
  doc.transact(() => {
    const target = first(paragraph);
    const at = r(target.length + 1);
    const kind = deletes ? r(12) : r(9);
    if (kind < 4) {
      target.insert(at, (typed = text));
      log.push(`browser: type ${index}@${at} ${text}`);
    } else if (kind < 7 && index) {
      const into = first(paragraphs[index - 1]!);
      into.insert(into.length, textsOf(paragraph).map(String).join(""));
      fragment.delete(place(paragraph), 1);
      log.push(`browser: join ${index}`);
    } else if (kind < 9) {
      const moved = String(target).slice(at);
      target.delete(at, target.length - at);
      const made = new Y.XmlElement("paragraph");
      const copy = new Y.XmlText();
      made.insert(0, [copy]);
      fragment.insert(place(paragraph) + 1, [made]);
      copy.insert(0, moved);
      log.push(`browser: split ${index}@${at}`);
    } else if (kind === 9) {
      target.delete(at, Math.min(3, target.length - at));
      log.push(`browser: delete ${index}@${at}`);
    } else if (paragraphs.length > 2) {
      fragment.delete(place(paragraph), 1);
      log.push(`browser: remove ${index}`);
    }
  });
  return typed;
}

/** The device's document: opened on a page body, its rows kept in `rows` with what their edits wrote. */
function open(body: Uint8Array, client: number, rows: Row[]) {
  const doc = new Y.Doc({ gc: false });
  const fragment = doc.getXmlFragment(field);
  const tracker = new MoveTracker(doc);
  Y.applyUpdate(doc, body);
  doc.clientID = client;
  tracker.addOwn(client);
  const { sv, ds } = Y.snapshot(doc);
  tracker.serverHolds(sv, ds);
  const model = bindDocument(fragment);
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  // Asked when the transaction ends, as the editing context asks; the update comes after that.
  let written: ReturnType<typeof writtenBy>;
  doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.local) written = writtenBy(fragment, transaction);
  });
  doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) rows.push({ bytes, typed: written?.typed ?? [], copies: written?.copies ?? [], gone: written?.gone ?? [], complete: !!written });
  });
  return {
    doc,
    tracker,
    model,
    history,
    close() {
      history.destroy();
      model.destroy();
      tracker.destroy();
      doc.destroy();
    },
  };
}

function walk(seed: number, told: boolean, kind: Kind) {
  const { equal, deletes, kept } = kind;
  const r = random(seed);
  const log: string[] = [];
  let next = UNIQUE;
  const letters = (count: number) => String.fromCharCode(...Array.from({ length: count }, () => next++));
  const page = kept
    ? Array.from({ length: 4 }, () => letters(2 + r(12)))
    : equal
      ? ["the plan the place", "Beta the place", "the the the ab", "an apple a day"]
      : ["Alpha line one", "Beta line two", "the the the ab", "Delta"];
  const origin = base(page[0]!, [page[1]!.slice(0, 5), page[1]!.slice(5)], page[2]!, page[3]!);
  const server = new Y.Doc();
  const browser = new Y.Doc();
  for (const doc of [server, browser]) {
    doc.getXmlFragment(field);
    Y.applyUpdate(doc, origin);
  }
  browser.clientID = 2_000_000 + seed;
  const byBrowser: string[] = [];
  const word = () => {
    if (kept) return letters(1 + r(9));
    return equal && r(4)
      ? Array.from({ length: 1 + r(4) }, () => "the plan ab a"[r(13)]).join("")
      : letters(1 + r(3)) + ["", "", "", " ", "ab", " the "][r(6)]!;
  };
  /** Letters each took off its own page, and did not bring back there. Told only where every letter is another one. */
  const taken = { device: new Set<string>(), browser: new Set<string>() };
  const taking = (who: keyof typeof taken, doc: Y.Doc, act: () => void) => {
    const before = kept ? lines(doc).join("") : "";
    act();
    const after = kept ? lines(doc).join("") : "";
    for (const letter of before) if (!after.includes(letter)) taken[who].add(letter);
    for (const letter of after) if (!before.includes(letter)) taken[who].delete(letter);
  };
  const browse = () => taking("browser", browser, () => byBrowser.push(browserEdit(browser, r, word(), deletes, log)));

  let body = Y.encodeStateAsUpdate(server);
  let rows: Row[] = [];
  let device = open(body, 1_000_000 + seed * 100, rows);
  const edit = () => taking("device", device.doc, () => deviceEdit(device.model, device.history, r, word(), kind, log));
  const read = () => {
    const now = Y.snapshot(server);
    device.tracker.serverHolds(now.sv);
    sync(server, device.doc);
    device.tracker.repair(now);
    body = Y.encodeStateAsUpdate(server);
    covered();
    log.push("read");
  };
  let sends = 0;
  /** The page last read holds what the server had acknowledged, so those rows go. */
  const covered = () => rows.splice(0, rows.length, ...rows.filter((row) => !row.acknowledged));
  const send = () => {
    if (device.tracker.unsettled(Y.snapshot(server))) read();
    const lost = kept && !r(4);
    sends++;
    for (const row of rows) {
      if (row.acknowledged) continue;
      row.sent ??= sends;
      Y.applyUpdate(server, row.bytes);
      if (lost) continue;
      device.tracker.acknowledged(row.bytes);
      row.acknowledged = true;
    }
    if (!kept) covered();
    log.push(lost ? "send, reply lost" : "send");
  };
  for (let n = 2 + r(14); n > 0; n--) {
    const step = r(20);
    if (step < 10) edit();
    else if (step < 13) browse();
    else if (step < 15) {
      sync(browser, server);
      log.push("browser: save");
    } else if (step < 16) {
      sync(server, browser);
      log.push("browser: read");
    } else if (step < 18) read();
    else {
      send();
      if (!kept) body = Y.encodeStateAsUpdate(server);
      else if (r(2)) {
        sync(server, browser);
        log.push("browser: read");
      }
    }
  }
  if (kept && r(2)) {
    // An edit undone once the browser has read it.
    for (let n = 1 + r(3); n > 0; n--) edit();
    send();
    sync(server, browser);
    log.push("browser: read");
    for (let n = 1 + r(2); n > 0; n--) taking("device", device.doc, () => device.history.undo());
    log.push("undo");
    browse();
  }
  if (!rows.length) edit();
  const shown = lines(device.doc);
  device.close();

  // The rows as a journal holds them: some merged, before they left, as one that left keeps its bytes.
  if (r(2)) {
    rows = rows.reduce<Row[]>((merged, row) => {
      const last = merged[merged.length - 1];
      if (!last || last.sent !== row.sent || !r(3)) return [...merged, row];
      const both = {
        bytes: Y.mergeUpdates([last.bytes, row.bytes]),
        typed: [...last.typed, ...row.typed],
        copies: [...last.copies, ...row.copies],
        gone: [...last.gone, ...row.gone],
        complete: last.complete && row.complete,
        sent: row.sent,
        acknowledged: row.acknowledged,
      };
      return [...merged.slice(0, -1), both];
    }, []);
  }
  const complete = rows.every((row) => row.complete);
  for (let n = r(4); n > 0; n--) browse();
  const saved = r(3) > 0;
  if (saved) sync(browser, server);
  const downloaded = r(2) === 0;
  log.push(
    `opened again on ${downloaded ? "the server's page" : "the page of the last read"}, ${rows.length} rows${saved ? ", the browser's edits saved" : ""}`,
  );
  if (downloaded) covered();
  device = open(downloaded ? Y.encodeStateAsUpdate(server) : body, 1_000_000 + seed * 100 + 1, rows);
  // As the iPad builds a page: what the server acknowledged first, held from the moment of its acknowledgment.
  const replay = (row: Row) => device.tracker.replay(row.bytes, () => Y.applyUpdate(device.doc, row.bytes), undefined, told && complete ? row : undefined);
  const stored = [...rows];
  for (const row of stored.filter(({ acknowledged }) => acknowledged)) {
    device.tracker.acknowledged(row.bytes);
    replay(row);
  }
  const { sv, ds } = Y.snapshot(device.doc);
  device.tracker.serverHolds(sv, ds);
  for (const row of stored.filter(({ acknowledged }) => !acknowledged)) replay(row);
  if (downloaded) device.tracker.repair(Y.snapshot(server));
  if (!saved) sync(browser, server);
  read();
  for (let n = r(3); n > 0; n--) browse();
  sync(browser, server);
  send();
  read();
  send();
  const ends = lines(server);
  expect(lines(device.doc), `seed ${seed}: the device shows what the server has`).toEqual(ends);

  // What the device typed is what it showed that neither the page nor the browser accounts for: told only of unique letters.
  const want = tally([...page, ...byBrowser]);
  for (const [letter, count] of tally(shown)) if (letter.charCodeAt(0) >= UNIQUE && !want.has(letter)) want.set(letter, count);
  const got = tally(ends);
  let missing = 0;
  let extra = 0;
  for (const letter of new Set([...want.keys(), ...got.keys()])) {
    const more = (got.get(letter) ?? 0) - (want.get(letter) ?? 0);
    if (more > 0) extra += more;
    else missing -= more;
  }
  device.close();
  server.destroy();
  browser.destroy();
  return {
    log,
    shown,
    ends,
    complete,
    missing,
    extra,
    // Of the letters nobody took, where each letter is another one.
    lost: [...want.keys()].filter((letter) => !got.has(letter) && !taken.device.has(letter) && !taken.browser.has(letter)),
    twice: [...got].filter(([, count]) => count > 1).map(([letter]) => letter),
  };
}

const report = (name: string, found: Record<string, number[]>) =>
  console.log(
    `${name}, ${SEEDS} from ${FROM}\n${Object.entries(found)
      .map(([what, seeds]) => `  ${what}: ${seeds.length} ${JSON.stringify(seeds)}`)
      .join("\n")}`,
  );

/**
 * Seeds in 1-28000 where records leave more wrong than text, or more missing. The iPad's editor README, "What remains",
 * says why, under "Moves told by records".
 */
const WORSE: Record<string, readonly number[]> = {
  unique: [337, 3096, 4320, 5795, 6154, 7604, 11518, 15438, 20079, 22511, 23044, 23313, 23334, 23667, 24067, 24371, 24535, 25608],
  equal: [
    557, 664, 1319, 2541, 4881, 5104, 6155, 6184, 7861, 8752, 9135, 9197, 9488, 9928, 10259, 11295, 11308, 11572, 13863, 14821, 15031, 15724, 15851, 16581,
    18506, 19042, 19594, 20862, 21593, 24329, 24405, 26329, 26463, 26879, 27057, 27224,
  ],
};
/** The same where rows are kept: where records show a letter twice that text does not. They lose none that text keeps. */
const KEPT_TWICE: Record<string, readonly number[]> = {
  "nobody deletes": [7094, 7698, 9817, 11101, 11130, 17321, 19274],
  "both delete": [7703, 11800, 16720, 27961],
};
/** Seeds that once went wrong by records and were cured, run each time after the first ones. */
const KEPT_CURED: Record<string, readonly number[]> = {
  "nobody deletes": [505, 2002, 2741, 5566, 18304, 19553, 22297, 22954],
  "both delete": [1805, 3318, 5349, 9442, 10166, 10249, 11913, 20647, 71502],
};

/** Opened again by records, a page is missing no more letters and shows no more twice than by text. */
it.fails("FAULT: random page 337: the start of a line is lost by records, where by text the line is put back", () => {
  const [text, records] = [false, true].map((told) => walk(337, told, { equal: false, deletes: false, kept: false }));
  expect(records!.missing + records!.extra).toBeLessThanOrEqual(text!.missing + text!.extra);
});

for (const [name, equal] of [
  ["unique", false],
  ["equal", true],
] as const) {
  it(`rows replayed by their records leave no more wrong than by text, with ${name} letters`, () => {
    const found: Record<string, number[]> = {
      "fewer characters wrong": [],
      "more characters wrong": [],
      "more missing, fewer wrong": [],
      "not told whole": [],
    };
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const [text, records] = [false, true].map((told) => walk(seed, told, { equal, deletes: false, kept: false })) as [
        ReturnType<typeof walk>,
        ReturnType<typeof walk>,
      ];
      const by = records.missing + records.extra - text.missing - text.extra;
      if (by > 0) found["more characters wrong"]!.push(seed);
      else if (records.missing > text.missing) found["more missing, fewer wrong"]!.push(seed);
      else if (by < 0) found["fewer characters wrong"]!.push(seed);
      if (!records.complete) found["not told whole"]!.push(seed);
      if (SHOW) console.log(JSON.stringify({ log: records.log, shown: records.shown, text: text.ends, records: records.ends }, null, 1));
    }
    if (COUNT) report(`${name}, nobody deletes`, found);
    expect([...found["more characters wrong"]!, ...found["more missing, fewer wrong"]!].filter((seed) => !WORSE[name]!.includes(seed))).toEqual([]);
  });

  it(`the same where both delete, with ${name} letters`, () => {
    const found: Record<string, number[]> = {
      "ends otherwise": [],
      "a typed letter gone": [],
      "a typed letter back": [],
      "a typed letter shown more often": [],
      "not told whole": [],
    };
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const [text, records] = [false, true].map((told) => walk(seed, told, { equal, deletes: true, kept: false })) as [
        ReturnType<typeof walk>,
        ReturnType<typeof walk>,
      ];
      const [before, after] = [tally(text.ends), tally(records.ends)];
      const unique = [...new Set([...before.keys(), ...after.keys()])]
        .filter((letter) => letter.charCodeAt(0) >= UNIQUE)
        .map((letter) => [before.get(letter) ?? 0, after.get(letter) ?? 0] as const);
      if (text.ends.join("\n") !== records.ends.join("\n")) found["ends otherwise"]!.push(seed);
      if (unique.some(([was, is]) => was && !is)) found["a typed letter gone"]!.push(seed);
      if (unique.some(([was, is]) => !was && is)) found["a typed letter back"]!.push(seed);
      if (unique.some(([was, is]) => was && is > was)) found["a typed letter shown more often"]!.push(seed);
      if (!records.complete) found["not told whole"]!.push(seed);
      if (SHOW) console.log(JSON.stringify({ log: records.log, shown: records.shown, text: text.ends, records: records.ends }, null, 1));
    }
    if (COUNT) report(`${name}, both delete`, found);
  });
}

for (const deletes of [false, true]) {
  const who = deletes ? "both delete" : "nobody deletes";
  it(`rows the server took, and undo and redo after them: records lose no letter that text keeps, where ${who}`, () => {
    const found: Record<string, number[]> = {
      "lost by records only": [],
      "lost by text only": [],
      "twice by records only": [],
      "twice by text only": [],
      "ends otherwise": [],
      "not told whole": [],
    };
    const seeds = Array.from({ length: SEEDS }, (_, k) => FROM + k);
    for (const seed of COUNT || SHOW ? seeds : [...seeds, ...KEPT_CURED[who]!]) {
      const [text, records] = [false, true].map((told) => walk(seed, told, { equal: false, deletes, kept: true })) as [
        ReturnType<typeof walk>,
        ReturnType<typeof walk>,
      ];
      for (const what of ["lost", "twice"] as const) {
        if (records[what].some((letter) => !text[what].includes(letter))) found[`${what} by records only`]!.push(seed);
        if (text[what].some((letter) => !records[what].includes(letter))) found[`${what} by text only`]!.push(seed);
      }
      if (text.ends.join("\n") !== records.ends.join("\n")) found["ends otherwise"]!.push(seed);
      if (!records.complete) found["not told whole"]!.push(seed);
      if (SHOW)
        console.log(
          JSON.stringify(
            {
              log: records.log,
              shown: records.shown,
              text: text.ends,
              records: records.ends,
              lost: [text.lost, records.lost],
              twice: [text.twice, records.twice],
            },
            null,
            1,
          ),
        );
    }
    if (COUNT) report(`kept, ${who}`, found);
    expect(found["lost by records only"]).toEqual([]);
    expect(found["twice by records only"]!.filter((seed) => !KEPT_TWICE[who]!.includes(seed))).toEqual([]);
  });
}
