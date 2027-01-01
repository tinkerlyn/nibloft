import assert from "node:assert/strict";
import { test } from "node:test";
import { pullsInShort, type PullOfItem } from "../src/github.js";
import { tIn } from "../src/i18n/index.js";
import { branchName, keysOfPull } from "../src/pull-keys.js";

const of = (more: { title?: string; branch?: string | null; description?: string }) =>
  keysOfPull({ title: "", branch: null, description: "", ...more }).map(({ key, moves }) => (moves ? key : `(${key})`));

test("a branch names an item at its start or after a slash", () => {
  assert.deepEqual(of({ branch: "web-12-login" }), ["WEB-12"]);
  assert.deepEqual(of({ branch: "WEB-12" }), ["WEB-12"]);
  assert.deepEqual(of({ branch: "ada/web-12_login" }), ["WEB-12"]);
  assert.deepEqual(of({ branch: "web-12/app-3" }), ["WEB-12", "APP-3"]);
  for (const branch of ["fix-web-12", "my_web-12", "web-012", "web-0", "web-12b", "web12", "vite-6.2", "", null])
    assert.deepEqual(of({ branch }), [], `${branch}`);
});

test("a title names them anywhere, as words of their own", () => {
  assert.deepEqual(of({ title: "WEB-12: Fix the login" }), ["WEB-12"]);
  assert.deepEqual(of({ title: "Fix the login [web-12] (APP-3)." }), ["WEB-12", "APP-3"]);
  assert.deepEqual(of({ title: "WEB-12 and web-12" }), ["WEB-12"]);
  for (const title of ["XWEB-12é", "éWEB-12", "a_WEB-12", "pre-WEB-12", "WEB-12x", "node-22.1", "WEB - 12", "ABCDEFGHIJK-1"])
    assert.deepEqual(of({ title }), [], title);
});

test("a title that takes another one back, or only refers to an item, does nothing to it", () => {
  // As GitHub's "Revert" writes them: the old title, and the old name of the branch. "REVERT-41" is a key too, if a project has that one.
  assert.deepEqual(of({ title: 'Revert "WEB-12 Fix the login"', branch: "revert-41-web-12-login" }), ["(REVERT-41)", "(WEB-12)"]);
  assert.deepEqual(of({ title: 'Revert "Fix the login"', branch: "revert-41-ada/web-12-login" }), ["(REVERT-41)", "(WEB-12)"]);
  assert.deepEqual(of({ title: "reverts: WEB-12" }), ["(WEB-12)"]);
  assert.deepEqual(of({ title: 'Reapply "WEB-12 Fix the login"', branch: "revert-43-revert-41-web-12-login" }), ["WEB-12", "(REVERT-43)"]);
  assert.deepEqual(of({ title: "Refs WEB-12: tidy up" }), ["(WEB-12)"]);
  assert.deepEqual(of({ title: "Refs: WEB-12, WEB-13 and [APP-3]" }), ["(WEB-12)", "(WEB-13)", "(APP-3)"]);
  assert.deepEqual(of({ title: "WEB-13 Tidy up (part of WEB-12)" }), ["WEB-13", "(WEB-12)"]);
  assert.deepEqual(of({ title: "WEB-12 Sign out, see WEB-12 and WEB-13" }), ["WEB-12", "(WEB-13)"]);
  // Said elsewhere, it does.
  assert.deepEqual(of({ title: "Refs WEB-12", description: "Fixes WEB-12" }), ["WEB-12"]);
  assert.deepEqual(of({ title: 'Revert "WEB-12"', branch: "web-14-back" }), ["WEB-14", "(WEB-12)"]);
  assert.deepEqual(of({ title: "Don't revert WEB-12, prefs WEB-13", branch: "reverted/app-3" }), ["APP-3", "WEB-12", "WEB-13"]);
});

test("a description does an item only after “fixes”, “closes” or “resolves”", () => {
  assert.deepEqual(of({ description: "Fixes WEB-12" }), ["WEB-12"]);
  assert.deepEqual(of({ description: "closed: web-12\nResolves   **APP-3**" }), ["WEB-12", "APP-3"]);
  assert.deepEqual(of({ description: "Fixes [WEB-12](https://nibloft.example/page/1)" }), ["WEB-12"]);
  assert.deepEqual(of({ description: "Fixes WEB-12, WEB-13 and APP-3, see OPS-1" }), ["WEB-12", "WEB-13", "APP-3", "(OPS-1)"]);
  assert.deepEqual(of({ description: "Refs WEB-12. Part of APP-3, and WEB-4" }), ["(WEB-12)", "(APP-3)", "(WEB-4)"]);
  assert.deepEqual(of({ description: "It prefixes WEB-12; fixes the login of WEB-13" }), ["(WEB-12)", "(WEB-13)"]);
  // What does it in one place does it, whatever another place says.
  assert.deepEqual(of({ branch: "web-12", description: "Refs WEB-12" }), ["WEB-12"]);
  assert.deepEqual(of({ description: "Refs WEB-12. Fixes WEB-12." }), ["WEB-12"]);
});

test("what a template tells its writer is left out", () => {
  assert.deepEqual(of({ description: "<!-- write Fixes WEB-1 here -->Fixes WEB-2<!-- or\nWEB-3 --> WEB-4 <!-- WEB-5" }), ["WEB-2", "(WEB-4)"]);
});

test("takes fifty at most, and a long text of a stranger in no time", () => {
  const many = Array.from({ length: 80 }, (_, i) => `WEB-${i + 1}`);
  assert.equal(of({ description: `Fixes ${many.join(", ")}` }).length, 50);
  const started = performance.now();
  for (const piece of ["fixes ", "Fixes WEB-1,     ", "<!--", "[[**__``", "a-", "WEB-1, and ", "A1-9".repeat(4), "-->", "fixes     \n"]) {
    const text = piece.repeat(Math.ceil(70_000 / piece.length));
    keysOfPull({ title: text, branch: text, description: text });
  }
  assert.ok(performance.now() - started < 3000);
});

test("a name for a branch has the key and as much of the title as is safe, in any language", () => {
  assert.equal(branchName("WEB-12", "Fix token refresh"), "web-12-fix-token-refresh");
  assert.equal(branchName("WEB-12", "Größe ändern: Œuvre d'été & l’Ørsted"), "web-12-grosse-andern-oeuvre-dete-lorsted");
  assert.equal(branchName("WEB-12", "$(rm -rf /) `x`; ..//a~b^c:d?*[e]\\ @{f} .lock\n"), "web-12-rm-rf-x-a-b-c-d-e-f-lock");
  for (const title of ["ログインを直す", "Исправить вход", "إصلاح", "🎉", "", "   "]) assert.equal(branchName("WEB-12", title), "web-12", title);
  assert.equal(branchName("WEB-12", "修复 login 页面 2"), "web-12-login-2");
  const long = branchName("WEB-12", "A very long title that goes on and on and says everything there is to say about it")!;
  assert.equal(long, "web-12-a-very-long-title-that-goes-on-and-on-and-says");
  assert.equal(branchName("WEB-12", "x".repeat(200)), "web-12");
  // Whatever it gives leads back to the item, and to no other.
  for (const title of ["Fix 1.2", "12", ".2", "APP-3 first", "/APP-3"]) assert.deepEqual(of({ branch: branchName("WEB-12", title) }), ["WEB-12"], title);
  // Nothing that wouldn't be recognised.
  for (const key of ["12", "WEB-", "WÉB-1", "LONGERTHANTEN-1"]) assert.equal(branchName(key, "Title"), null, key);
});

test("the pull requests of an item in a few words", () => {
  const t = (key: Parameters<typeof tIn>[1], params?: Parameters<typeof tIn>[2]) => tIn("en", key, params);
  const short = (...states: PullOfItem["state"][]) => {
    const said = pullsInShort(
      states.map((state, i) => ({ number: 41 + i, state })),
      t,
    );
    return said && `${said.text} ${said.tone}`;
  };
  assert.equal(short(), null);
  assert.equal(short("open"), "#41 · open green");
  assert.equal(short("closed"), "#41 · closed red");
  assert.equal(short("open", "draft"), "2 PRs · open green");
  assert.equal(short("draft", "draft"), "2 PRs · draft gray");
  assert.equal(short("merged", "open"), "1 of 2 merged green");
  assert.equal(short("merged", "merged"), "2 PRs · merged purple");
  // One that was given up counts only while there is no other.
  assert.equal(short("closed", "merged"), "#42 · merged purple");
  assert.equal(short("closed", "closed"), "2 PRs · closed red");
});
