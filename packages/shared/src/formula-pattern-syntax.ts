/**
 * Reads the regular expressions of formulas, with the grammar that JavaScript uses without its `u` flag (including the
 * lenient rules browsers keep for old patterns). See formula-pattern.ts for how they are matched.
 */

/** UTF-16 code units as sorted, separate ranges: [from, to, from, to…], both ends included. */
export type CharSet = readonly number[];

export type PatternNode =
  | { type: "set"; set: CharSet }
  | { type: "seq"; items: PatternNode[] }
  | { type: "alt"; items: PatternNode[] }
  | { type: "group"; index: number; body: PatternNode }
  /** Groups `firstGroup` up to, not including, `endGroup` are inside `body`: each repetition forgets them. */
  | { type: "repeat"; body: PatternNode; min: number; max: number; greedy: boolean; firstGroup: number; endGroup: number }
  | { type: "assert"; kind: AssertionKind; negate: boolean }
  | { type: "look"; body: PatternNode; ahead: boolean; negate: boolean; hasGroups: boolean }
  /** What a group matched. Several groups can share a name, in different alternatives. */
  | { type: "reference"; groups: number[]; ignoreCase: boolean };

export type AssertionKind = "start" | "end" | "lineStart" | "lineEnd" | "word";

export interface ParsedPattern {
  root: PatternNode;
  /** Number of capturing groups. */
  groups: number;
  names: ReadonlyMap<string, number[]>;
  hasReference: boolean;
  /** How much was done to prepare case-insensitive sets, for the caller's account of the work. */
  caseWork: number;
}

/** The pattern isn't a regular expression. */
export class PatternSyntaxError extends Error {}

const MAX_UNIT = 0xffff;

function normalized(ranges: number[]): CharSet {
  const pairs: [number, number][] = [];
  for (let i = 0; i < ranges.length; i += 2) pairs.push([ranges[i]!, ranges[i + 1]!]);
  pairs.sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  for (const [from, to] of pairs) {
    if (out.length && from <= out[out.length - 1]! + 1) out[out.length - 1] = Math.max(out[out.length - 1]!, to);
    else out.push(from, to);
  }
  return out;
}

function inverted(set: CharSet): CharSet {
  const out: number[] = [];
  let from = 0;
  for (let i = 0; i < set.length; i += 2) {
    if (set[i]! > from) out.push(from, set[i]! - 1);
    from = set[i + 1]! + 1;
  }
  if (from <= MAX_UNIT) out.push(from, MAX_UNIT);
  return out;
}

const DIGITS: CharSet = [0x30, 0x39];
const WORDS: CharSet = [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a];
const SPACES: CharSet = [
  0x09, 0x0d, 0x20, 0x20, 0xa0, 0xa0, 0x1680, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x202f, 0x205f, 0x205f, 0x3000, 0x3000, 0xfeff, 0xfeff,
];
const LINE_ENDS: CharSet = [0x0a, 0x0a, 0x0d, 0x0d, 0x2028, 0x2029];
const CLASS_ESCAPES: Record<string, CharSet> = {
  d: DIGITS,
  D: inverted(DIGITS),
  w: WORDS,
  W: inverted(WORDS),
  s: SPACES,
  S: inverted(SPACES),
};
const ANYTHING: CharSet = [0, MAX_UNIT];
const NOT_LINE_END = inverted(LINE_ENDS);

// --- Ignoring case ----------------------------------------------------------------------------

/** A character as compared by a pattern that ignores case. */
export function foldCase(unit: number): number {
  const upper = String.fromCharCode(unit).toUpperCase();
  if (upper.length !== 1) return unit;
  const code = upper.charCodeAt(0);
  return unit >= 128 && code < 128 ? unit : code;
}

let cased: { units: number[]; alike: Map<number, number[]> } | undefined;
/** The characters that have others alike, in order, and for each the whole family. */
function casedCharacters() {
  if (cased) return cased;
  const families = new Map<number, number[]>();
  for (let unit = 0; unit <= MAX_UNIT; unit++) {
    const folded = foldCase(unit);
    if (folded === unit) continue;
    const family = families.get(folded);
    if (family) family.push(unit);
    else families.set(folded, foldCase(folded) === folded ? [folded, unit] : [unit]);
  }
  const alike = new Map<number, number[]>();
  for (const family of families.values()) if (family.length > 1) for (const unit of family) alike.set(unit, family);
  cased = { units: [...alike.keys()].sort((a, b) => a - b), alike };
  return cased;
}

// --- Parser -----------------------------------------------------------------------------------

const QUANTIFIER = /\{(\d+)(?:(,)(\d*))?\}/y;
const MODIFIERS = /\(\?([ims]*)(?:(-)([ims]*))?:/y;
const NAME_START = /[$_\p{ID_Start}]/u;
const NAME_PART = /[$\u200c\u200d\p{ID_Continue}]/u;

export function parsePattern(src: string): ParsedPattern {
  let pos = 0;
  let groups = 0;
  let caseWork = 0;
  let ignoreCase = false;
  let multiline = false;
  let dotAll = false;
  const names = new Map<string, number[]>();
  /** Alternatives around the current place, to tell groups of the same name that can't both take part. */
  let path: { parent: number; branch: number }[] = [];
  const namePaths = new Map<string, (typeof path)[]>();
  let disjunctions = 0;
  const references: { node: { groups: number[] }; name: string }[] = [];
  let hasReference = false;

  const fail = (): never => {
    throw new PatternSyntaxError();
  };

  // References need the number of groups, and \k its meaning, before the groups have been read.
  let totalGroups = 0;
  let named = false;
  for (let i = 0, inClass = false; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "(" && !inClass) {
      if (src[i + 1] !== "?") totalGroups++;
      else if (src[i + 2] === "<" && src[i + 3] !== "=" && src[i + 3] !== "!") {
        totalGroups++;
        named = true;
      }
    }
  }

  function withCase(set: CharSet): CharSet {
    if (!ignoreCase) return set;
    const { units, alike } = casedCharacters();
    const extra: number[] = [];
    for (let i = 0; i < set.length; i += 2) {
      let low = 0;
      let high = units.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (units[middle]! < set[i]!) low = middle + 1;
        else high = middle;
      }
      for (; low < units.length && units[low]! <= set[i + 1]!; low++) {
        caseWork++;
        for (const unit of alike.get(units[low]!)!) if (unit !== units[low]) extra.push(unit, unit);
      }
    }
    return extra.length ? normalized([...set, ...extra]) : set;
  }
  const setOf = (set: CharSet): PatternNode => ({ type: "set", set: withCase(set) });
  const unitNode = (unit: number) => setOf([unit, unit]);

  function hex(digits: number): number | undefined {
    const text = src.slice(pos, pos + digits);
    if (text.length < digits || /[^0-9a-fA-F]/.test(text)) return undefined;
    pos += digits;
    return parseInt(text, 16);
  }

  /** An escape for one character, after the backslash. */
  function characterEscape(inClass: boolean): number {
    const c = src[pos]!;
    if (c >= "0" && c <= "7") {
      // Up to three octal digits, up to \377.
      let value = 0;
      for (let digits = 0; digits < 3 && src[pos]! >= "0" && src[pos]! <= "7" && value * 8 + Number(src[pos]) <= 0o377; digits++) value = value * 8 + Number(src[pos++]);
      return value;
    }
    if (c === "c") {
      const letter = src[pos + 1] ?? "";
      if (/[a-zA-Z]/.test(letter) || (inClass && /[0-9_]/.test(letter))) {
        pos += 2;
        return letter.charCodeAt(0) % 32;
      }
      return 0x5c; // The backslash itself, and the c is read again.
    }
    pos++;
    switch (c) {
      case "f": return 0x0c;
      case "n": return 0x0a;
      case "r": return 0x0d;
      case "t": return 0x09;
      case "v": return 0x0b;
      case "x": return hex(2) ?? 0x78;
      case "u": return hex(4) ?? 0x75;
      case "k": return named ? fail() : 0x6b;
      default: return c.charCodeAt(0);
    }
  }

  function characterClass(): PatternNode {
    pos++;
    const negate = src[pos] === "^";
    if (negate) pos++;
    const ranges: number[] = [];
    /** One member: a character, or a set such as \d. */
    const member = (): number | CharSet => {
      if (pos >= src.length) return fail();
      if (src[pos] !== "\\") return src.charCodeAt(pos++);
      pos++;
      if (pos >= src.length) return fail();
      const set = CLASS_ESCAPES[src[pos]!];
      if (set) {
        pos++;
        return set;
      }
      if (src[pos] === "b") {
        pos++;
        return 8;
      }
      return characterEscape(true);
    };
    const add = (item: number | CharSet) => {
      if (typeof item === "number") ranges.push(item, item);
      else for (const unit of item) ranges.push(unit);
    };
    while (src[pos] !== "]") {
      const from = member();
      if (src[pos] !== "-" || src[pos + 1] === "]" || pos + 1 >= src.length) {
        add(from);
        continue;
      }
      pos++;
      const to = member();
      if (typeof from === "number" && typeof to === "number") {
        if (from > to) fail();
        ranges.push(from, to);
      } else {
        add(from);
        add(0x2d);
        add(to);
      }
    }
    pos++;
    const set = withCase(normalized(ranges));
    return { type: "set", set: negate ? inverted(set) : set };
  }

  function groupName(): string {
    // After "<", up to ">". Unicode escapes are allowed in names.
    let name = "";
    for (;;) {
      if (pos >= src.length) return fail();
      if (src[pos] === ">") break;
      let c: string;
      if (src[pos] === "\\") {
        pos++;
        if (src[pos++] !== "u") return fail();
        const braces = /^\{([0-9a-fA-F]+)\}/.exec(src.slice(pos));
        let code: number;
        if (braces) {
          code = parseInt(braces[1]!, 16);
          pos += braces[0].length;
          if (code > 0x10ffff) return fail();
        } else {
          code = hex(4) ?? fail();
          if (code >= 0xd800 && code <= 0xdbff && src.startsWith("\\u", pos)) {
            const back = pos;
            pos += 2;
            const low = hex(4);
            if (low !== undefined && low >= 0xdc00 && low <= 0xdfff) code = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
            else pos = back;
          }
        }
        c = String.fromCodePoint(code);
      } else {
        c = String.fromCodePoint(src.codePointAt(pos)!);
        pos += c.length;
      }
      if (!(name ? NAME_PART : NAME_START).test(c)) return fail();
      name += c;
    }
    if (!name) return fail();
    pos++;
    return name;
  }

  function disjunction(): PatternNode {
    const parent = disjunctions++;
    const outer = path;
    const items: PatternNode[] = [];
    for (;;) {
      path = [...outer, { parent, branch: items.length }];
      items.push(alternative());
      if (src[pos] !== "|") break;
      pos++;
    }
    path = outer;
    return items.length === 1 ? items[0]! : { type: "alt", items };
  }

  function closeGroup() {
    if (src[pos] !== ")") fail();
    pos++;
  }

  function alternative(): PatternNode {
    const items: PatternNode[] = [];
    while (pos < src.length && src[pos] !== "|" && src[pos] !== ")") items.push(term());
    return items.length === 1 ? items[0]! : { type: "seq", items };
  }

  function quantified(body: PatternNode, firstGroup: number): PatternNode {
    let min: number;
    let max: number;
    const c = src[pos];
    if (c === "*" || c === "+" || c === "?") {
      min = c === "+" ? 1 : 0;
      max = c === "?" ? 1 : Infinity;
      pos++;
    } else {
      QUANTIFIER.lastIndex = pos;
      const counts = c === "{" ? QUANTIFIER.exec(src) : null;
      if (!counts) return body;
      min = Number(counts[1]);
      max = counts[2] ? (counts[3] ? Number(counts[3]) : Infinity) : min;
      if (min > max) fail();
      pos += counts[0].length;
    }
    const greedy = src[pos] !== "?";
    if (!greedy) pos++;
    return { type: "repeat", body, min, max, greedy, firstGroup: firstGroup + 1, endGroup: groups + 1 };
  }

  function look(length: number, ahead: boolean, negate: boolean): PatternNode {
    const firstGroup = groups;
    pos += length;
    const body = disjunction();
    closeGroup();
    const node: PatternNode = { type: "look", body, ahead, negate, hasGroups: groups > firstGroup };
    // Only what looks ahead can be repeated.
    return ahead ? quantified(node, firstGroup) : node;
  }

  function term(): PatternNode {
    const firstGroup = groups;
    const c = src[pos]!;
    switch (c) {
      case "^":
        pos++;
        return { type: "assert", kind: multiline ? "lineStart" : "start", negate: false };
      case "$":
        pos++;
        return { type: "assert", kind: multiline ? "lineEnd" : "end", negate: false };
      case "(": {
        if (src[pos + 1] !== "?") {
          pos++;
          return captured(firstGroup);
        }
        if (src.startsWith("(?=", pos)) return look(3, true, false);
        if (src.startsWith("(?!", pos)) return look(3, true, true);
        if (src.startsWith("(?<=", pos)) return look(4, false, false);
        if (src.startsWith("(?<!", pos)) return look(4, false, true);
        if (src.startsWith("(?<", pos)) {
          pos += 3;
          const name = groupName();
          const same = namePaths.get(name) ?? [];
          for (const other of same) if (!other.some((o) => path.some((p) => p.parent === o.parent && p.branch !== o.branch))) fail();
          namePaths.set(name, [...same, path]);
          names.set(name, [...(names.get(name) ?? []), firstGroup + 1]);
          return captured(firstGroup);
        }
        MODIFIERS.lastIndex = pos;
        const modifiers = MODIFIERS.exec(src);
        if (!modifiers) return fail();
        const [whole, on = "", minus, off = ""] = modifiers;
        if (minus && !on && !off) fail();
        if (new Set(on + off).size !== on.length + off.length) fail();
        pos += whole.length;
        const before = [ignoreCase, multiline, dotAll] as const;
        ignoreCase = on.includes("i") || (ignoreCase && !off.includes("i"));
        multiline = on.includes("m") || (multiline && !off.includes("m"));
        dotAll = on.includes("s") || (dotAll && !off.includes("s"));
        const body = disjunction();
        [ignoreCase, multiline, dotAll] = before;
        closeGroup();
        return quantified(body, firstGroup);
      }
      case ".":
        pos++;
        return quantified({ type: "set", set: dotAll ? ANYTHING : NOT_LINE_END }, firstGroup);
      case "[":
        return quantified(characterClass(), firstGroup);
      case "\\":
        return escape(firstGroup);
      case "*":
      case "+":
      case "?":
        return fail();
      case "{":
        QUANTIFIER.lastIndex = pos;
        if (QUANTIFIER.test(src)) return fail();
    }
    pos++;
    return quantified(unitNode(c.charCodeAt(0)), firstGroup);
  }

  function captured(firstGroup: number): PatternNode {
    groups++;
    const body = disjunction();
    closeGroup();
    return quantified({ type: "group", index: firstGroup + 1, body }, firstGroup);
  }

  function escape(firstGroup: number): PatternNode {
    pos++;
    if (pos >= src.length) return fail();
    const c = src[pos]!;
    if (c === "b" || c === "B") {
      pos++;
      return { type: "assert", kind: "word", negate: c === "B" };
    }
    if (CLASS_ESCAPES[c]) {
      pos++;
      return quantified(setOf(CLASS_ESCAPES[c]), firstGroup);
    }
    if (c >= "1" && c <= "9") {
      const digits = /^\d+/.exec(src.slice(pos))![0];
      // A number above the number of groups isn't a reference.
      if (Number(digits) <= totalGroups) {
        pos += digits.length;
        hasReference = true;
        return quantified({ type: "reference", groups: [Number(digits)], ignoreCase }, firstGroup);
      }
    }
    if (c === "k" && named) {
      if (src[pos + 1] !== "<") return fail();
      pos += 2;
      const node = { type: "reference" as const, groups: [] as number[], ignoreCase };
      references.push({ node, name: groupName() });
      hasReference = true;
      return quantified(node, firstGroup);
    }
    return quantified(unitNode(characterEscape(false)), firstGroup);
  }

  const root = disjunction();
  if (pos < src.length) fail();
  for (const { node, name } of references) node.groups = names.get(name) ?? fail();
  return { root, groups, names, hasReference, caseWork };
}
