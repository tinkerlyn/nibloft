import assert from "node:assert/strict";
import { test } from "node:test";
import { accountManagementDestination } from "../src/account-management.js";
import { normalizeHref } from "../src/links.js";
import { mobileRedirectUriSchema } from "../src/mobile.js";

test("an e-mail address becomes a mailto link, and what only looks like one does not", () => {
  for (const address of ["a@b.c", "first.last+tag@mail.example.com", "zoë@exämple.de", "a@b..c", "a@..c", "a@b.c.", "a@-.-", "a@b:1.c"])
    assert.equal(normalizeHref(` ${address} `), `mailto:${address}`);
  for (const [text, href] of [
    ["a@b", "https://a@b"],
    ["a@.c", "https://a@.c"],
    ["a@b.", "https://a@b."],
    ["a@b.c/d", "https://a@b.c/d"],
    ["a@b@c.d", "https://a@b@c.d"],
    ["a:b@c.d", null],
    ["@b.c", "https://@b.c"],
    ["a@", null],
    ["a@.", "https://a@."],
    ["a b@c.d", null],
    ["a@b .c", null],
  ] as const)
    assert.equal(normalizeHref(text), href, text);
});

test("an app's own scheme needs a dot before a letter", () => {
  const accepts = (uri: string) => mobileRedirectUriSchema.safeParse(uri).success;
  for (const uri of ["nibloft:/callback", "com.example.app:/callback", "a.b:/", "a..b:/", "a-1.b2-:/x", "a.1.b:/x", "a.b.:/x", "https://example.com/callback"])
    assert.equal(accepts(uri), true, uri);
  for (const uri of [
    "example:/callback",
    "a.:/x",
    "a.1:/x",
    "a.-b:/x",
    "a+b.c:/x",
    "a.b+c:/x",
    ".a.b:/x",
    "1.a:/x",
    "A.b:/x",
    "a.b://x",
    "a.b:x",
    "javascript:/x",
  ])
    assert.equal(accepts(uri), false, uri);
});

test("account management is on another host, whatever dots end the names", () => {
  const app = "https://notes.example.com";
  for (const [value, destination] of [
    ["https://accounts.example.com", "https://accounts.example.com/"],
    ["https://accounts.example.com./manage", "https://accounts.example.com./manage"],
    ["https://notes.example.com", undefined],
    ["https://NOTES.example.com./", undefined],
    ["https://notes.example.com:8443/", undefined],
    ["https://./", undefined],
    ["http://accounts.example.com", undefined],
    ["https://user@accounts.example.com", undefined],
    ["https://accounts.example.com/?a", undefined],
    [undefined, undefined],
  ])
    assert.equal(accountManagementDestination(value, app), destination, value);
  assert.equal(accountManagementDestination("https://notes.example.com/", `${app}./`), undefined);
});
