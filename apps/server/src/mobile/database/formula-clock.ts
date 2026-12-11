import { FormulaError, parseFormula, type DatabaseProperty, type FormulaNode } from "@nibloft/shared";

const lambdas = new Set(["map", "filter", "find", "findIndex", "some", "every", "sort"]);
const preservingCalls = new Set(["first", "last", "at", "flat", "slice", "reverse", "unique", "concat", "if", "ifs"]);

/** Include clock reads through local formulas, rollups and lookups on the specific relation. */
export function clockProperties(
  properties: DatabaseProperty[],
  initial: Iterable<string> = [],
  relatedNames: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
) {
  const clock = new Set(initial);
  const readers = new Map<string, Set<string>>();
  const byName = new Map(properties.map((p) => [p.name, p]));
  for (const property of properties) {
    if (property.type !== "formula" || !property.config.expression?.trim()) continue;
    type Origins = string[] | null;
    const combine = (items: Origins[]): Origins => items.some((item) => item === null) ? null : items.flatMap((item) => item ?? []);
    function sources(node: FormulaNode, scope = new Map<string, Origins>()): Origins {
      switch (node.type) {
        case "prop": {
          if (node.of) {
            const origin = sources(node.of, scope);
            if (origin === null || origin.some((id) => relatedNames.get(id)?.has(node.name))) clock.add(property.id);
            return null;
          }
          const column = byName.get(node.name);
          if (!column) return null;
          const users = readers.get(column.id) ?? new Set<string>();
          users.add(property.id);
          readers.set(column.id, users);
          return column.type === "relation" && column.config.databaseId ? [column.config.databaseId] : [];
        }
        case "var":
          return scope.get(node.name) ?? null;
        case "call": {
          if (node.name === "now" || node.name === "today") clock.add(property.id);
          if (node.name === "let" || node.name === "lets") {
            const nested = new Map(scope);
            for (let i = 0; i + 1 < node.args.length; i += 2) {
              const name = node.args[i]!;
              const value = sources(node.args[i + 1]!, nested);
              if (name.type === "str") nested.set(name.value, value);
              else clock.add(property.id);
            }
            return sources(node.args.at(-1)!, nested);
          }
          if (lambdas.has(node.name)) {
            const input = node.args[0] ? sources(node.args[0], scope) : [];
            const nested = new Map(scope).set("current", input).set("index", []);
            const result = node.args[1] ? sources(node.args[1], nested) : [];
            if (node.name === "map") return result;
            return node.name === "filter" || node.name === "find" || node.name === "sort" ? input : [];
          }
          const argumentsFound = node.args.map((arg) => sources(arg, scope));
          return preservingCalls.has(node.name) ? combine(argumentsFound) : null;
        }
        case "list":
          return combine(node.items.map((item) => sources(item, scope)));
        case "unary":
          sources(node.arg, scope);
          return [];
        case "binary":
          sources(node.left, scope);
          sources(node.right, scope);
          return [];
        case "cond":
          sources(node.test, scope);
          return combine([sources(node.then, scope), sources(node.else, scope)]);
        default:
          return [];
      }
    }
    try {
      sources(parseFormula(property.config.expression));
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
    }
  }
  for (const id of clock) for (const reader of readers.get(id) ?? []) clock.add(reader);
  return clock;
}
