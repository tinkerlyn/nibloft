// The plugins that ship with Nibloft speak every language the interface does: their manifests and the text tables in
// their code. A plugin or a text added without one of them fails here.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const LANGUAGES = ["en", "fr", "de", "es", "it"];
const PLUGINS = path.join(import.meta.dirname, "../plugins");
const plugins = fs.readdirSync(PLUGINS).sort();

/** Manifest fields that people read. */
const TEXT_FIELDS = ["name", "description", "title", "label", "help", "keywords"];
/** Names of products and services, the same in every language (embed providers are site names too). */
const BRANDS = ["Nextcloud", "Anthropic (Claude)", "Mistral AI"];

const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();

/** What is wrong with a `{ en, fr, de, es, it }` of texts, or of objects and lists of texts. */
function problems(table: Record<string, unknown>, where: string): string[] {
  const found: string[] = [];
  const compare = (en: unknown, other: unknown, at: string) => {
    if (typeof en === "string") {
      if (typeof other !== "string" || !other.trim()) found.push(`${at}: no text`);
      else if (placeholders(en) !== placeholders(other)) found.push(`${at}: not the placeholders of English`);
    } else if (en && typeof en === "object") {
      const theirs = (other && typeof other === "object" ? other : {}) as Record<string, unknown>;
      for (const key of new Set([...Object.keys(en), ...Object.keys(theirs)])) {
        if (!(key in en)) found.push(`${at}.${key}: not in English`);
        else compare((en as Record<string, unknown>)[key], theirs[key], `${at}.${key}`);
      }
    } else found.push(`${at}: write texts as plain strings`);
  };
  for (const language of Object.keys(table)) if (!LANGUAGES.includes(language)) found.push(`${where}: unexpected language "${language}"`);
  for (const language of LANGUAGES) compare(table.en, table[language], `${where} [${language}]`);
  return found;
}

function manifestProblems(value: unknown, at: string): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const here = `${at}.${(child as { id?: string; key?: string } | null)?.id ?? (child as { key?: string } | null)?.key ?? key}`;
    if (key === "embeds") return [];
    if (!TEXT_FIELDS.includes(key)) return manifestProblems(child, here);
    if (typeof child === "string") return BRANDS.includes(child) ? [] : [`${here}: "${child}" is in one language only`];
    return problems(child as Record<string, unknown>, here);
  });
}

/** The value written as a literal, or undefined for anything computed. */
function literal(node: ts.Node): unknown {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  return Object.fromEntries(
    node.properties.map((p) => (ts.isPropertyAssignment(p) ? [(p.name as ts.Identifier).text, literal(p.initializer)] : [p.getText(), undefined])),
  );
}

function scripts(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    // Libraries of other projects, served as they are.
    if (entry.isDirectory()) return entry.name === "leaflet" ? [] : scripts(file);
    return entry.name.endsWith(".js") ? [file] : [];
  });
}

/** Every language table of a file (an object with an `en` entry), and each place that picks a text by testing the language. */
function readScript(file: string) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const name = path.relative(PLUGINS, file);
  const tables: { where: string; table: Record<string, unknown> }[] = [];
  const tests: string[] = [];
  const visit = (node: ts.Node) => {
    const where = () => `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    if (ts.isObjectLiteralExpression(node) && node.properties.some((p) => p.name?.getText() === "en")) {
      tables.push({ where: where(), table: literal(node) as Record<string, unknown> });
    } else if (ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())) {
      const other = [node.left, node.right].some((side) => ts.isStringLiteralLike(side) && LANGUAGES.slice(1).includes(side.text));
      if (other && /locale/i.test(node.getText())) tests.push(`${where()}: put the texts in a table by language`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { tables, tests };
}

describe("bundled plugins in every language", () => {
  it.each(plugins)("%s: manifest", (plugin) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGINS, plugin, "manifest.json"), "utf8"));
    expect(manifestProblems(manifest, plugin)).toEqual([]);
  });

  it("/embed puts the Embed block first, before Video, which only has the word among its keywords", () => {
    const { blocks } = JSON.parse(fs.readFileSync(path.join(PLUGINS, "embed/manifest.json"), "utf8"));
    // The "/" menu lists first what starts with the typed word, in its title or its description.
    const later = LANGUAGES.filter((l) => ![blocks[0].title[l], blocks[0].description[l]].some((text) => text.toLowerCase().startsWith("embed")));
    expect(later).toEqual([]);
  });

  it("text tables in the code", () => {
    const read = plugins.flatMap((plugin) => scripts(path.join(PLUGINS, plugin))).map(readScript);
    const tables = read.flatMap((r) => r.tables);
    expect(tables.length).toBeGreaterThan(10);
    expect(tables.flatMap(({ where, table }) => problems(table, where))).toEqual([]);
    expect(read.flatMap((r) => r.tests)).toEqual([]);
  });

  it("the timer's texts, listed in the order of the languages", () => {
    const file = path.join(PLUGINS, "timer/assets/strings.js");
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const declaration = source.statements
      .filter(ts.isVariableStatement)
      .flatMap((s) => [...s.declarationList.declarations])
      .find((d) => d.name.getText() === "texts");
    const texts = Object.entries(literal(declaration!.initializer!) as Record<string, string[]>);
    expect(texts.length).toBeGreaterThan(100);
    const wrong = texts.filter(([, list]) => list.length !== LANGUAGES.length || list.some((t) => !t?.trim() || placeholders(t) !== placeholders(list[0]!)));
    expect(wrong.map(([key]) => key)).toEqual([]);
  });
});
