import { appendFileSync, cpSync } from "node:fs";
import { afterAll } from "vitest";
import * as Y from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { ReplicaManager } from "../../../src/storage/manager";
import { identity, page } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { disk } from "./disk-fault";
import { author, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * What the `body-disk` tests share. A page of four lines is open on an iPad with an unsent change, a browser changed the
 * same lines since, and the real download queue brings the newer page (`bring`) while the disk fails (`disk-fault.ts`).
 * Written in the review of the change that stores a newer body and its repair in one write. Every word is marked, so
 * `judge` can count it: in the end each is there once, and only the person's own are in the recovery text.
 *
 * By default a sample of each sweep. `NIBLOFT_BODY_DISK=1` runs all of it and `NIBLOFT_BODY_DISK=2/7` every seventh case
 * from the third on; `NIBLOFT_BODY_DISK_ONLY` takes the cases with these values (JSON, a list per field) and
 * `NIBLOFT_BODY_DISK_OUT` names a file that takes one line of JSON per case, to compare two versions. All of
 * `body-disk.test.ts` is not clean: it meets the faults the other three pin, at another sign-in and with three failed
 * writes in a row, so compare it.
 */
export type Cleanup = (() => Promise<unknown>)[];
export const quiet = (job: Promise<unknown>) => job.catch(() => undefined);
export const turns = async (count: number) => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};
export const count = (value: string, piece: string) => value.split(piece).length - 1;

const LINES = ["alpha1", "mid1", "beta1", "gamma1"];
/** Long enough that a word typed behind a joined line leaves it recognisable: a move is told by what two texts share. */
const line = (word: string) => `${word} was here first`;
const OTHER_PAGE = ["qone1", "qtwo1"];
/** Words a browser types after the page was downloaded. */
const LATER = ["web1", "web2"];
/** Everything that is not the person's own. */
export const FOREIGN = [...LINES, ...LATER];

function seed(w: World, pageId: string, lines: readonly string[]) {
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser that reads the server before each save. */
function browser(w: World, cleanup: Cleanup) {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const text = (index: number) => (lines.get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const save = (change: () => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  return {
    type: (index: number, value: string) => save(() => text(index).insert(text(index).length, value)),
    /** Joins the paragraph at `index` into the one before it. */
    join: (index: number) =>
      save(() => {
        text(index - 1).insert(text(index - 1).length, text(index).toString());
        lines.delete(index, 1);
      }),
    remove: (index: number) => save(() => lines.delete(index, 1)),
  };
}
export type Browser = ReturnType<typeof browser>;

const join = (pane: TestPane, index: number) => {
  const { status } = pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[index]!.ref, offset: 0 } });
  if (status !== "applied") throw new Error(`not joined: ${status}`);
};

type Scene = {
  /** The iPad's change, unsent; `settle` lets it be stored before the next. */
  ipad: (pane: TestPane, settle: () => Promise<void>) => Promise<void>;
  web: (browser: Browser) => void;
  /** The person's words. */
  own?: string[];
  /** Words the browser deletes, and words it adds. */
  gone?: string[];
  more?: string[];
};
export const SCENES = {
  "typing, its line joined away": { ipad: async (pane) => void pane.insert(1, 0, "mine1 "), web: (web) => web.join(1), own: ["mine1"] },
  "typing, its line deleted": { ipad: async (pane) => void pane.insert(1, 0, "mine1 "), web: (web) => web.remove(1), own: ["mine1"], gone: ["mid1"] },
  "a join into a line joined away": { ipad: async (pane) => join(pane, 2), web: (web) => web.join(1) },
  "two joins, the browser makes the first": {
    ipad: async (pane, settle) => {
      join(pane, 2);
      await settle();
      join(pane, 1);
    },
    web: (web) => web.join(2),
  },
  "the same join": { ipad: async (pane) => join(pane, 2), web: (web) => web.join(2) },
  "a join, the browser types in the line": { ipad: async (pane) => join(pane, 2), web: (web) => web.type(2, " web1"), more: ["web1"] },
  "typing and Enter, the line deleted": {
    ipad: async (pane, settle) => {
      pane.insert(1, 0, "mine1 mine2 ");
      await settle();
      pane.edit({ type: "split", at: { block: pane.view!.blocks[1]!.ref, offset: 6 } });
    },
    web: (web) => web.remove(1),
    own: ["mine1", "mine2"],
    gone: ["mid1"],
  },
  "typing in two lines, one deleted and one joined away": {
    ipad: async (pane, settle) => {
      pane.insert(1, 0, "mine1 ");
      await settle();
      pane.insert(2, 0, "mine2 ");
    },
    web: (web) => {
      web.remove(2);
      web.join(1);
    },
    own: ["mine1", "mine2"],
    gone: ["beta1"],
  },
  "typing and a join, the browser types and joins there": {
    ipad: async (pane, settle) => {
      pane.insert(1, 0, "mine1 ");
      await settle();
      join(pane, 1);
    },
    web: (web) => {
      web.type(1, " web1");
      web.join(2);
    },
    own: ["mine1"],
    more: ["web1"],
  },
} satisfies Record<string, Scene>;
export type SceneName = keyof typeof SCENES;
export const scenes = Object.keys(SCENES) as SceneName[];

/** An empty replica made once per test file and copied into each world, so that no case pays for the migrations. */
let template: Promise<string> | undefined;
async function prepared(root: string) {
  template ??= (async () => {
    const made = makeTestTempDir("nibloft-replica-");
    const files = nodeFiles(made);
    const replica = await new ReplicaManager(nodeSql, files).open(identity);
    await replica.close();
    files.invalidate();
    return made;
  })();
  cpSync(await template, root, { recursive: true });
}
afterAll(async () => {
  if (template) await removeTestTempDir(await template);
});

/** The page open and the scene made on both sides, all of it stored. The page reads nothing itself and nothing is sent until `goOn`. */
export async function start(cleanup: Cleanup, name: SceneName, strict: boolean, { otherPage = false } = {}) {
  const scene: Scene = SCENES[name];
  const w = await world(cleanup, otherPage ? [page("p"), page("q")] : undefined, { strict });
  await prepared(w.root);
  seed(w, "p", LINES.map(line));
  if (otherPage) seed(w, "q", OTHER_PAGE);
  const d = await w.launch({ realQueue: true });
  w.fault.changes = w.fault.snapshot = () => new ConnectionError("offline", { delivery: "unsent" });
  d.sendContext.online = () => false;
  const a = d.open();
  const q = otherPage ? d.open("q") : undefined;
  await d.settle();
  const web = browser(w, cleanup);
  await scene.ipad(a, () => d.settle());
  await d.settle();
  scene.web(web);
  const own = [...(scene.own ?? [])];
  const others = [...LINES.filter((word) => !scene.gone?.includes(word)), ...(scene.more ?? [])];
  return { w, d, a, q, web, own, others };
}

/** The queue hears of the newer page, and fetches it as the catalog changes (`change`). */
export async function bring(w: World, d: Launch, change: Parameters<Launch["publish"]>[0] = {}) {
  await d.replica.write((tx) =>
    tx.run({ table: "download_pages", key: "p" }, "UPDATE download_pages SET wanted_version = ? WHERE page_id = 'p'", [w.server.sequence("p")]),
  );
  await d.publish(change);
}

/** The network is back. */
export function online(w: World, d: Launch) {
  w.fault.changes = w.fault.snapshot = undefined;
  d.sendContext.online = () => d.alive();
}

/** The app goes on: Retry where a page asks for it, sends and polls. */
export async function goOn(w: World, d: Launch, rounds = 4) {
  online(w, d);
  for (let i = 0; i < rounds; i++) {
    const state = d.sessions.session("p")?.state;
    if (state?.status === "open" && state.readOnly === "failed") d.sessions.session("p")!.retry();
    await quiet(d.settle());
    d.drafts.sender.resume();
    await quiet(d.send());
    await quiet(w.time.advance(PROBE_INTERVAL));
    await quiet(d.settle());
  }
}

/** What is wrong in the end; `pane` is the open page, if one is. */
export async function judge(w: World, d: Launch, own: readonly string[], others: readonly string[], pane?: TestPane) {
  const shown = paragraphs(w.server.doc("p")).join("|");
  const recovered = (await d.recovered()) ?? "";
  const once = (word: string, times: number) => (times === 1 ? [] : [`${times ? "twice" : "lost"} ${word}`]);
  const wrong = [
    ...others.flatMap((word) => once(word, count(shown, word))),
    ...own.flatMap((word) => once(word, count(shown, word) + count(recovered, word))),
    ...FOREIGN.filter((word) => count(recovered, word)).map((word) => `foreign ${word}`),
  ];
  const rows = (await d.rows()).length;
  if (rows) wrong.push(`left ${rows}`);
  if (pane) {
    if (pane.text().join("|") !== shown) wrong.push("shows another page");
    const state = d.sessions.session("p")?.state;
    if (state?.status !== "open" || state.readOnly !== null) wrong.push(`state ${JSON.stringify(state)}`);
  }
  return { wrong: wrong.sort(), page: shown, recovered };
}

const WANTED = process.env.NIBLOFT_BODY_DISK;
const [PART, PARTS] = WANTED?.includes("/") ? (WANTED.split("/").map(Number) as [number, number]) : [0, 1];
const ONLY = Object.entries(JSON.parse(process.env.NIBLOFT_BODY_DISK_ONLY ?? "{}") as Record<string, unknown[]>);
export const ALL = !!WANTED || ONLY.length > 0;

/** The cases of a sweep that run: about `sample` of them by default, spread over all. */
export function chosen<T extends object>(cases: readonly T[], sample: number): T[] {
  if (ALL) return cases.filter((one, at) => at % PARTS === PART && ONLY.every(([field, values]) => values.includes((one as Record<string, unknown>)[field])));
  // A step without a divisor in common with the count meets every value of every field.
  const divisor = (x: number, y: number): number => (y ? divisor(y, x % y) : x);
  let step = Math.max(1, Math.floor(cases.length / sample));
  while (divisor(step, cases.length) > 1) step++;
  return cases.filter((_, at) => at % step === 0);
}

/** Runs the cases one after the other, and returns those that end otherwise than `known` says: right, by default. */
export async function sweep<T extends object>(
  cleanup: Cleanup,
  cases: readonly T[],
  run: (one: T) => Promise<{ wrong: string[] }>,
  known: (one: T) => string[] = () => [],
) {
  const bad: string[] = [];
  for (const one of cases) {
    const end = await run(one).catch((error: Error) => ({ wrong: [`error ${error.message}`] }));
    disk.rule = undefined;
    for (const stop of cleanup.splice(0).reverse()) await stop();
    if (process.env.NIBLOFT_BODY_DISK_OUT) appendFileSync(process.env.NIBLOFT_BODY_DISK_OUT, `${JSON.stringify({ ...one, ...end })}\n`);
    if (end.wrong.join() !== known(one).join()) bad.push(`${JSON.stringify(one)}: ${end.wrong.join(", ") || "right"}`);
  }
  return bad;
}
