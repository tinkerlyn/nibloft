import assert from "node:assert/strict";
import { test } from "node:test";
import { fillTemplate } from "../src/buttons.js";

const vars = {
  today: "2026-12-27",
  now: "2026-12-27T09:30",
  user: "Zoë",
  "user.email": "zoe@example.com",
  me: "u1",
  "page.title": "Plan",
  "page.url": "https://notes.example/page/p1",
  "row.title": "Milk",
  "row.Unit price": "3 €",
  "row.名前": "牛乳",
  "form.Größe": "L",
  "created.title": "New",
  "created.url": "https://notes.example/page/c1",
};
const cases = (list: [text: string, filled: string][], values: Record<string, string> = vars) => {
  for (const [text, filled] of list) assert.equal(fillTemplate(text, values), filled, JSON.stringify(text));
};

test("each kind of placeholder is filled in, as often as it is written", () => {
  cases([
    ["{{today}} {{now}}", "2026-12-27 2026-12-27T09:30"],
    ["{{user}} <{{user.email}}> {{me}}", "Zoë <zoe@example.com> u1"],
    ["[{{page.title}}]({{page.url}})", "[Plan](https://notes.example/page/p1)"],
    ["{{row.title}}: {{form.Größe}}", "Milk: L"],
    ["{{created.title}} {{created.url}}", "New https://notes.example/page/c1"],
    ["{{me}}{{me}} {{me}}", "u1u1 u1"],
    ["", ""],
    ["No placeholder", "No placeholder"],
  ]);
});

test("names are read without the spaces around them and in any case", () => {
  cases([
    ["{{ user }}{{\n\tuser\u00a0}}", "ZoëZoë"],
    ["{{USER}} {{Page.Title}} {{FORM.GRÖSSE}} {{FORM.GRÖßE}}", "Zoë Plan  L"],
    ["{{row.Unit price}} {{ROW.unit PRICE }}", "3 € 3 €"],
    ["{{row.Unit  price}}", ""],
    ["名前：{{row.名前}}。", "名前：牛乳。"],
  ]);
  cases([["{{A}} {{a}}", "first first"]], { a: "first", A: "second" });
});

test("unknown names become empty", () => {
  cases([
    ["a{{unknown}}b{{row.Gone}}c", "abc"],
    ["{{constructor}}{{__proto__}}{{toString}}", ""],
    ["{{ }}|{{ \n }}", "|"],
    // A formula is worked out before, by the server (FORMULA_TEMPLATE).
    ["{{= 1 + 1}}", ""],
  ]);
  cases([["{{user}}", ""]], {});
});

test("braces that hold no placeholder stay as written", () => {
  cases([
    ["{{}}", "{{}}"],
    ["{user} {{user} {user}} {{user", "{user} {{user} {user}} {{user"],
    ["}}user{{", "}}user{{"],
    ["{{{user}}}", "{Zoë}"],
    ["{{{{user}}}}", "{{Zoë}}"],
    ["{{a{{user}}b}}", "{{aZoëb}}"],
    ["{{us{er}}", "{{us{er}}"],
    ["{{ user } }", "{{ user } }"],
    // There is no way to escape a placeholder.
    ["\\{{user}}", "\\Zoë"],
    ['{"a":{"b":"{{user}}"}}', '{"a":{"b":"Zoë"}}'],
  ]);
});

test("values are put in as they are, and not read as templates themselves", () => {
  cases([["{{a}} {{b}} {{c}}{{d}}me}}", "{{me}} $& $1 $$ {{me}}"]], { a: "{{me}}", b: "$& $1 $$", c: "{", d: "{", me: "secret" });
});

test("escape adapts every value to where it is put", () => {
  const inJson = (value: string) => JSON.stringify(value).slice(1, -1);
  const body = fillTemplate('{"text":"{{a}}","none":"{{b}}"}', { a: 'He said "hi"\n{{me}}', me: "secret" }, inJson);
  assert.deepEqual(JSON.parse(body), { text: 'He said "hi"\n{{me}}', none: "" });
  assert.equal(
    fillTemplate("{{a}}{{b}}", { a: "x" }, (value) => `[${value}]`),
    "[x][]",
  );
});
