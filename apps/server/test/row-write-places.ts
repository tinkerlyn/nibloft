import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Finds the places in the server that can change a row's title, cells, database or place in the trash, or add a row. */

const WATCHED = ["title", "props", "parentId", "deletedAt"];
const SQL_WRITE = /\b(?:UPDATE|INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO)\s+(?:main\.)?["`]?pages\b["`]?([\s\S]*)/i;
const SQL_WATCHED = /\b(?:title|props|parent_id|deleted_at)["`]?\s*=/i;

/** Columns that `.set(…)` names. Null: they can't be read from the code, so it may be any. */
function columnsSet(call: ts.CallExpression): string[] | null {
  const chained = call.parent;
  if (!ts.isPropertyAccessExpression(chained) || chained.name.text !== "set" || !ts.isCallExpression(chained.parent)) return null;
  const values = chained.parent.arguments[0];
  if (!values || !ts.isObjectLiteralExpression(values)) return null;
  const names = values.properties.map((entry) =>
    ts.isSpreadAssignment(entry) || !entry.name || ts.isComputedPropertyName(entry.name) ? null : entry.name.getText(),
  );
  return names.includes(null) ? null : (names as string[]);
}

/** The route or the functions around it, from the outside in. */
function placeOf(node: ts.Node): string {
  const names: string[] = [];
  for (let at = node.parent; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) names.unshift(at.name.getText());
    else if (
      (ts.isVariableDeclaration(at) || ts.isPropertyAssignment(at)) &&
      at.initializer &&
      (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))
    )
      names.unshift(at.name.getText().replaceAll('"', ""));
    else if (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && /^(get|post|put|patch|delete)$/.test(at.expression.name.text)) {
      const route = at.arguments[0];
      if (route && ts.isStringLiteral(route) && at.arguments.length > 1) names.unshift(`${at.expression.name.text.toUpperCase()} ${route.text}`);
    }
  }
  return names.join(" › ") || "(top)";
}

/** `file › place`, and how many writes there are. */
export function rowWritePlaces(files: Iterable<[name: string, source: string]>): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [name, source] of files) {
    if (!source.includes("pages")) continue;
    const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const note = (node: ts.Node) => {
      const place = `${name} › ${placeOf(node)}`;
      found[place] = (found[place] ?? 0) + 1;
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const table = node.arguments[0]?.getText();
        if ((method === "insert" || method === "update") && (table === "pages" || table?.endsWith(".pages"))) {
          const set = method === "update" ? columnsSet(node) : null;
          if (!set || set.some((column) => WATCHED.includes(column))) note(node);
        }
      } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
        const text = node
          .getText()
          .slice(1, -1)
          .replaceAll(/\$\{(?:schema\.)?pages\}/g, "pages");
        const write = SQL_WRITE.exec(text);
        // Of an UPDATE only what stands before its condition is written.
        if (write && (!/^UPDATE/i.test(write[0]) || SQL_WATCHED.test(write[1]!.split(/\bWHERE\b/i)[0]!) || /\$\{/.test(write[1]!.split(/\bWHERE\b/i)[0]!)))
          note(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return found;
}

export function serverSources(): [string, string][] {
  const root = path.join(import.meta.dirname, "../src");
  return fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => [name.replaceAll(path.sep, "/"), fs.readFileSync(path.join(root, name), "utf8")]);
}
