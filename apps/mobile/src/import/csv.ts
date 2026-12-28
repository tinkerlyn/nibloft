// Adapted from apps/server/src/import.ts and apps/server/src/databases.ts (AGPL-3.0).
// The server still owns value conversion, linked-row permissions and writes.
export const maxCsvRows = 5_000;
export const maxCsvBytes = 5 * 1024 * 1024;

export type Property = { name: string; type: string };
export type Mapping = { header: string; target?: Property; action: "match" | "create" | "ignore" };

/** `keepKeys`: whether the rows keep the keys (WEB-7) the file has. Left out by an import from before it was asked. */
export function csvBody(csv: string, createColumns: boolean, keepKeys?: boolean) {
  return { csv, createColumns, ...(keepKeys !== undefined && { keepKeys }) };
}

export function readCsv(csv: string): { error: "emptyCsv" | "csvTooLarge" | "tooManyRows" } | { rows: string[][] } {
  if (new TextEncoder().encode(JSON.stringify(csvBody(csv, false, false))).length > maxCsvBytes) return { error: "csvTooLarge" };
  const source = csv.replace(/^\uFEFF/, "");
  const firstLine = source.slice(0, source.search(/\r?\n|$/));
  const count = (c: string) => firstLine.split(c).length;
  const separator = [",", ";", "\t"].reduce((best, c) => (count(c) > count(best) ? c : best), ",");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  function endRow() {
    row.push(field);
    if (row.some((cell) => cell.trim())) rows.push(row);
    row = [];
    field = "";
  }
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === separator) {
      row.push(field);
      field = "";
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      endRow();
      if (rows.length > maxCsvRows + 1) return { error: "tooManyRows" };
    } else field += c;
  }
  endRow();
  if (rows.length > maxCsvRows + 1) return { error: "tooManyRows" };
  if (rows.length < 2) return { error: "emptyCsv" };
  return { rows };
}

const writable = new Set([
  "title",
  "text",
  "number",
  "currency",
  "percent",
  "date",
  "select",
  "status",
  "multi_select",
  "checkbox",
  "url",
  "email",
  "phone",
  "person",
  "relation",
]);
const booleanWords = new Set([
  "oui",
  "non",
  "yes",
  "no",
  "true",
  "false",
  "vrai",
  "faux",
  "ja",
  "nein",
  "wahr",
  "falsch",
  "sí",
  "si",
  "verdadero",
  "falso",
  "vero",
  "✓",
  "✔",
]);
const nameKey = (name: string) => name.trim().toLowerCase();

function inferType(lines: string[][], index: number) {
  const values = lines.flatMap((line) => {
    const value = line[index]?.trim().slice(0, 20_000);
    return value ? [value] : [];
  });
  if (!values.length) return "text";
  if (values.every((value) => /^-?\d+(\.\d+)?$/.test(value.replace(/[\s €$£%]/g, "").replace(",", ".")))) {
    return values.some((value) => /[€$£]/.test(value)) ? "currency" : "number";
  }
  if (values.every((value) => booleanWords.has(value.toLowerCase()))) return "checkbox";
  if (
    values.every((value) => {
      const start = value.split(/\s*(?:→|->)\s*/)[0]!.trim();
      return /^\d{4}-\d{2}-\d{2}/.test(start) || /^\d{1,2}[/.-]\d{1,2}[/.-]\d{4}$/.test(start);
    })
  )
    return "date";
  return "text";
}

/** Whether the file has a column named like an ID column, whose keys its rows could keep. */
export const hasKeyColumn = ([header = []]: string[][], properties: readonly Property[]) =>
  properties.some(({ name, type }) => type === "unique_id" && header.some((column) => nameKey(column) === nameKey(name)));

export function mapCsv([header = [], ...lines]: string[][], properties: readonly Property[], createColumns: boolean, keepKeys?: boolean): Mapping[] {
  const title = properties.find(({ type }) => type === "title");
  if (!title) return [];
  const byName = new Map(properties.map((property) => [nameKey(property.name), property]));
  const titleIndex = header.findIndex((column) => nameKey(column) === nameKey(title.name));
  const known = (column: string) => byName.get(nameKey(column));
  const isId = (column: string) => known(column)?.type === "unique_id";
  let titleAt = Math.max(0, titleIndex);
  if (titleIndex < 0 && keepKeys !== undefined && isId(header[0] ?? "")) {
    // "ID, Status, Summary": the first column that is none of the database's, else the first that holds no keys.
    const other = header.findIndex((column) => column.trim() && !known(column));
    titleAt = Math.max(other >= 0 ? other : header.findIndex((column) => !isId(column)), 0);
  }
  const keyed = new Set<Property>();
  return header.map((column, index) => {
    const header = column.trim();
    const key = nameKey(header);
    if (index === titleAt) return { header, target: title, action: "match" };
    const property = byName.get(key);
    if (property && property.type !== "title" && writable.has(property.type)) return { header, target: property, action: "match" };
    if (keepKeys && property?.type === "unique_id" && !keyed.has(property)) {
      keyed.add(property);
      return { header, target: property, action: "match" };
    }
    if (property || !header || !createColumns) return { header, action: "ignore" };
    byName.set(key, title);
    return { header, target: { name: header.slice(0, 100), type: inferType(lines, index) }, action: "create" };
  });
}
