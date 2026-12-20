import assert from "node:assert/strict";
import { test } from "node:test";
import { ftsQuery, searchExtract } from "../src/search.js";

// The server's /api/search and the iPad's offline search both build their FTS5 query with this function.
test("every word must appear and the last one may be unfinished", () => {
  assert.equal(ftsQuery("Café  au lait"), '"Café" "au" "lait"*');
  assert.equal(ftsQuery("art"), '"art"*');
  assert.equal(ftsQuery("re-use"), '"re" "use"*');
});

test("operators, quotes and punctuation are plain separators", () => {
  assert.equal(ftsQuery('a" OR b'), '"a" "OR" "b"*');
  assert.equal(ftsQuery("title: x*"), '"title" "x"*');
  assert.equal(ftsQuery("--"), null);
  assert.equal(ftsQuery("🎉"), null);
  assert.equal(ftsQuery(""), null);
});

test("words are read in NFC, and only the first twelve count", () => {
  assert.equal(ftsQuery("e\u0301cole"), '"école"*');
  assert.equal(ftsQuery("1 2 3 4 5 6 7 8 9 10 11 12 13"), '"1" "2" "3" "4" "5" "6" "7" "8" "9" "10" "11" "12"*');
  assert.equal(ftsQuery("博物 館"), '"博物" "館"*');
});

test("row suggestions accept every word unfinished, in titles only", () => {
  assert.equal(ftsQuery("inv 20", true), 'title : ("inv"* "20"*)');
});

test("the extract prefers marked content, then marked cells, then says the title matched", () => {
  assert.deepEqual(searchExtract({ kind: "page", titleSnippet: "x", body: "a \u0001b\u0002", cells: "" }), { snippet: "a \u0001b\u0002", match: "content" });
  assert.deepEqual(searchExtract({ kind: "row", body: "", cells: "\u0001v\u0002" }), { snippet: "\u0001v\u0002", match: "cells" });
  assert.deepEqual(searchExtract({ kind: "page", titleSnippet: "\u0001T\u0002", body: "start", cells: "c" }), { snippet: "start", match: "title" });
  assert.deepEqual(searchExtract({ kind: "row", titleSnippet: "\u0001T\u0002", body: "start", cells: "c" }), { snippet: "c", match: "title" });
  assert.deepEqual(searchExtract({ kind: "page" }), { snippet: "" });
});
