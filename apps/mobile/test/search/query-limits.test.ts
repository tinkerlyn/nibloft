// Regression cases from independent review: query edge cases and parity semantics that need no server.
import { afterEach, expect, it, vi } from "vitest";
import { querySearch, searchReplica } from "../../src/search/query";
import { body, catalog, page, saveBody, searchFixture } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function open() {
  const f = await searchFixture();
  cleanup.push(f.close);
  return f;
}

const hostile = [
  '"',
  '""',
  '"unterminated',
  "*",
  "caf*",
  "-café",
  "NEAR(café straße)",
  "café NEAR straße",
  "AND",
  "OR",
  "NOT café",
  "title:café",
  "text:café",
  "(café)",
  "^café",
  "{text}: café",
  "café + straße",
  "\u0000café",
  "\u0001café\u0002",
  "\uD800",
  "\uDFFF\uD800",
  "🌿",
  "🌿🌿🌿",
  "שלום",
  "مرحبا بالعالم",
  "x".repeat(10_000),
  "word ".repeat(2_000).trim(),
  "a".repeat(250),
  "İstanbul",
  "ǅ",
  "é",
  "ﬁle",
  "Ⅻ",
  "１２３",
];

it("hostile input never throws and keeps literal meaning", async () => {
  const { replica } = await open();
  await catalog(replica, [
    { ...page("a"), title: "Café near Straße and or not" },
    { ...page("b"), title: "שלום עולם" },
    { ...page("c"), title: "İstanbul file １２３" },
  ]);
  await replica.write((tx) => saveBody(tx, "a", body('NEAR the AND operator: title:café (paren) "quoted" a*b x-y')));
  for (const q of hostile) expect(Array.isArray(await searchReplica(replica, q))).toBe(true);
  expect((await searchReplica(replica, "NEAR")).map(({ id }) => id)).toContain("a");
  expect((await searchReplica(replica, "AND")).map(({ id }) => id)).toContain("a");
  expect((await searchReplica(replica, "title:café")).map(({ id }) => id)).toContain("a");
});

it("short term bound: a title beyond the first 24,000 catalog entries", async () => {
  const { replica } = await open();
  const pages = Array.from({ length: 30_000 }, (_, i) => ({ ...page("p" + String(i).padStart(5, "0")), title: "Filler page " + i }));
  pages[29_990] = { ...pages[29_990]!, title: "Quarterly QX review" };
  pages[10] = { ...pages[10]!, title: "Early QX memo" };
  await catalog(replica, pages);
  const short = (await searchReplica(replica, "qx")).map(({ id }) => id);
  const long = (await searchReplica(replica, "qx review")).map(({ id }) => id);
  expect(long).toContain("p29990");
  expect(short).toContain("p00010");
  expect(short, "a two-letter title term past the scan window is not found").toContain("p29990");
}, 120_000);

it("short term bound in Document passages", async () => {
  const { replica } = await open();
  const pages = Array.from({ length: 400 }, (_, i) => ({ ...page("d" + String(i).padStart(4, "0")) }));
  await catalog(replica, pages);
  for (let i = 0; i < 400; i += 20) {
    await replica.write(function* (tx) {
      for (let j = i; j < i + 20; j++) {
        const paragraphs = Array.from({ length: 70 }, (_, k) => `Passage ${k} of ${j} ${j === 399 && k === 69 ? "the QX code" : "nothing here"}`);
        yield* saveBody(tx, pages[j]!.id, body(...paragraphs));
      }
    });
  }
  const hits = (await searchReplica(replica, "qx")).map(({ id }) => id);
  expect((await querySearch(replica, "qx")).rebuilding).toBe(false);
  expect(hits, "a two-letter body term past 24,000 passages is not found").toContain("d0399");
}, 120_000);
