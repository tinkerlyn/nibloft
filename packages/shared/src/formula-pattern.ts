import { foldCase, parsePattern, type AssertionKind, type CharSet, type PatternNode } from "./formula-pattern-syntax.js";
import type { FormulaWork } from "./formula-work.js";

/**
 * Regular expressions for formulas, with the results of JavaScript's own (without the `u` flag), but where the work is
 * bounded: a formula is computed on a server that serves everybody, by a single thread.
 *
 * A pattern becomes a list of instructions. One pass over the text, from its end to its start, finds from which places
 * and instructions a match can still succeed. The match is then read off going forward: where JavaScript would try one
 * way, fail and come back for the other, it is already known which one succeeds. Nothing is tried twice, so the work is
 * in proportion to the text and the pattern, for all matches of a text together. What each place allows is kept as a
 * numbered state, shared by the places that allow the same (a "lazy automaton"), which is what makes it quick.
 *
 * Patterns with references to groups (\1) can't be matched that way. They are tried in order as JavaScript does, one
 * counted step at a time, but for the numbers of repetitions after which the next character can't match.
 *
 * All work is counted in units that depend on the pattern and the text only, never on time or on what was computed
 * before, so that the server, the browser and the iPad agree on a formula that goes over its allowance.
 */

/** The allowance of the cell a pattern is used in, shared with everything else the formula computes. */
export type PatternWork = FormulaWork<Pattern>;

/**
 * What one use of a pattern may take of it. A usual pattern takes some 60,000 on a text of 5,000 characters, the longest
 * accepted, and under 1,000 on a title, so that a formula can go through the titles of thousands of related pages.
 */
const CALL_WORK = 2_000_000;

/** The pattern is too large, or needs more work than is left. */
export class PatternWorkError extends Error {}

function spend(work: PatternWork, units: number) {
  work.left -= units;
  if (work.left < 0) throw new PatternWorkError();
}

/** The longest text a pattern is matched against: a larger number of repetitions is the same as no limit. */
export const MAX_PATTERN_TEXT = 5_000;
const MAX_INSTRUCTIONS = 10_000;
const MAX_CLASSES = 500;

// Units, by measurement.
const PER_CALL = 300;
const PER_CHARACTER = 5;
const PER_FACT = 4;
const PER_LOOKUP = 20;
const PER_LOOK = 5;
const PER_SYMBOL = 80;
const PER_RUN = 10;
const PER_STATE = 80;
const PER_INSTRUCTION = 5;
const PER_STEP = 8;
const PER_READ = 2;

// --- Instructions -----------------------------------------------------------------------------

/**
 * JavaScript drops a repetition that matched nothing, except those a minimum asks for. So inside a repeated part, an
 * instruction can be reached in two ways: "fresh", when this repetition has yet to read a character, and not. `END`
 * refuses a fresh one. The innermost repetition is enough: once it has read something, so have those around it.
 */
const enum Op {
  /** The whole pattern has matched. */
  MATCH,
  NEVER,
  /** Reads one character of the set x. */
  CHAR,
  /** Reads any number of characters of the set x. */
  STAR,
  /** Reads y to z characters of the set x, or without limit if z is -1. */
  RUN,
  /** Goes on with the next instruction or with y. Prefers the next one if greedy. */
  SPLIT,
  JUMP,
  /** Notes the place as start or end (x) of a group. */
  SAVE,
  /** Forgets groups x to y. */
  RESET,
  /** Goes on if a fact (x) about this place is so (y = 1) or isn't. */
  FACT,
  /** Like FACT for a look around that holds, taking over its groups. */
  LOOK,
  /** One more repetition (next instruction) or out (y). */
  REPEAT,
  /** After a repetition: back to its REPEAT (x), or on if x is -1. */
  END,
  /** Reads the text that one of some groups (x) has. */
  REFERENCE,
}

/** What the instructions after a RUN ask of the place where it ends, before anything else can happen there. */
interface Follow {
  /** Facts (a number and 1 or 0 each) that must hold. */
  facts: number[];
  /** The set of the next character, or the reference whose text comes next. -1 if that isn't known. */
  set: number;
  reference: number;
}

const FACT_KINDS: AssertionKind[] = ["start", "end", "lineStart", "lineEnd", "word"];

interface Program {
  /** 1 to read forward, -1 for what looks behind. */
  direction: 1 | -1;
  op: Uint8Array;
  x: Int32Array;
  y: Int32Array;
  z: Int32Array;
  greedy: Uint8Array;
  /** Where a state keeps whether an instruction can succeed: reached otherwise, and fresh (-1 outside repetitions). */
  at: Int32Array;
  fresh: Int32Array;
  /** Bytes of a state, a multiple of 4. */
  width: number;
  /** Which facts of FACT_KINDS it asks for, as bits, which looks, and its RUN instructions, with the number of each. */
  facts: number;
  looks: number[];
  runs: number[];
  runNumbers: Int32Array;
  /** How many RUN instructions the programs before it have: the pattern's own comes first, then its looks. */
  runBase: number;
  hasFresh: boolean;
  /** For patterns with references, by RUN instruction. */
  follows: (Follow | undefined)[];
  /** Units to compute a state from the next one. */
  stepCost: number;
  automaton: Automaton | undefined;
}

interface Look {
  program: Program;
  negate: boolean;
}

export interface Pattern {
  groups: number;
  names: ReadonlyMap<string, number[]>;
  program: Program;
  /** Inner ones first. */
  looks: Look[];
  hasReference: boolean;
  references: { groups: number[]; ignoreCase: boolean }[];
  /** Class of a character: characters that no set of the pattern tells apart. */
  classes: Uint16Array;
  bounds: Int32Array;
  boundClasses: Uint16Array;
  classCount: number;
  /** sets × classes: whether a set has the class. */
  members: Uint8Array;
  /** Units to prepare the pattern. Counted once in a cell, prepared before or not. */
  cost: number;
  /** The cell that uses it, or used it last. */
  owner: PatternWork | undefined;
}

/** Fewest characters a part reads. Kept, since a repeated part is written out several times. */
function leastWidth(node: PatternNode, known: Map<PatternNode, number>): number {
  let width = known.get(node);
  if (width !== undefined) return width;
  const of = (part: PatternNode) => leastWidth(part, known);
  switch (node.type) {
    case "set":
      width = 1;
      break;
    case "seq":
      width = node.items.reduce((sum, item) => sum + of(item), 0);
      break;
    case "alt":
      width = Math.min(...node.items.map(of));
      break;
    case "group":
      width = of(node.body);
      break;
    case "repeat":
      width = node.min ? Math.min(node.min * of(node.body), MAX_PATTERN_TEXT + 1) : 0;
      break;
    default:
      width = 0;
  }
  known.set(node, width);
  return width;
}

/** Prepares a pattern. `captures`: whether the groups are needed, not only the whole match. */
function compile(src: string, captures: boolean): Pattern {
  const parsed = parsePattern(src);
  const keepGroups = captures || parsed.hasReference;
  const sets: CharSet[] = [];
  const setIds = new Map<string, number>();
  const looks: Look[] = [];
  const lookIds = new Map<PatternNode, number>();
  const references: Pattern["references"] = [];
  const widths = new Map<PatternNode, number>();

  const setId = (set: CharSet) => {
    const key = set.join();
    let id = setIds.get(key);
    if (id === undefined) {
      id = sets.length;
      sets.push(set);
      setIds.set(key, id);
    }
    return id;
  };
  let total = 0;

  function program(root: PatternNode, direction: 1 | -1): Program {
    const op: number[] = [];
    const x: number[] = [];
    const y: number[] = [];
    const z: number[] = [];
    const greedy: number[] = [];
    const inside: boolean[] = [];
    let depth = 0;
    let facts = 0;
    const usedLooks = new Set<number>();
    const runs: number[] = [];

    const add = (o: Op, a = 0, b = 0, c = 0, g = 1): number => {
      if (++total > MAX_INSTRUCTIONS) throw new PatternWorkError();
      op.push(o);
      x.push(a);
      y.push(b);
      z.push(c);
      greedy.push(g);
      inside.push(depth > 0);
      return op.length - 1;
    };

    const emit = (node: PatternNode): void => {
      switch (node.type) {
        case "set":
          add(Op.CHAR, setId(node.set));
          return;
        case "seq":
          if (direction === 1) node.items.forEach(emit);
          else for (let i = node.items.length - 1; i >= 0; i--) emit(node.items[i]!);
          return;
        case "alt": {
          const jumps: number[] = [];
          node.items.forEach((item, i) => {
            if (i === node.items.length - 1) return emit(item);
            const split = add(Op.SPLIT);
            emit(item);
            jumps.push(add(Op.JUMP));
            y[split] = op.length;
          });
          for (const jump of jumps) y[jump] = op.length;
          return;
        }
        case "group":
          if (!keepGroups) return emit(node.body);
          add(Op.SAVE, node.index * 2 + (direction === 1 ? 0 : 1));
          emit(node.body);
          add(Op.SAVE, node.index * 2 + (direction === 1 ? 1 : 0));
          return;
        case "assert": {
          const fact = FACT_KINDS.indexOf(node.kind);
          facts |= 1 << fact;
          add(Op.FACT, fact, node.negate ? 0 : 1);
          return;
        }
        case "look": {
          let id = lookIds.get(node);
          if (id === undefined) {
            const inner = program(node.body, node.ahead ? 1 : -1);
            id = looks.length;
            looks.push({ program: inner, negate: node.negate });
            lookIds.set(node, id);
          }
          usedLooks.add(id);
          if (parsed.hasReference || (keepGroups && node.hasGroups && !node.negate)) add(Op.LOOK, id, node.negate ? 0 : 1);
          else add(Op.FACT, FACT_KINDS.length + id, node.negate ? 0 : 1);
          return;
        }
        case "reference":
          references.push(node);
          add(Op.REFERENCE, references.length - 1);
          return;
        case "repeat":
          repeat(node);
      }
    };

    const repeat = (node: PatternNode & { type: "repeat" }) => {
      const { min, greedy: first } = node;
      let { max } = node;
      if (max === 0) return;
      // Beyond the longest text, one repetition more or less makes no difference.
      if (max - min >= MAX_PATTERN_TEXT) max = Infinity;
      if (min * leastWidth(node.body, widths) > MAX_PATTERN_TEXT) {
        add(Op.NEVER);
        return;
      }
      let body = node.body;
      while (body.type === "group" && !keepGroups) body = body.body;
      if (body.type === "set") {
        const set = setId(body.set);
        const g = first ? 1 : 0;
        // Short ones are written out. Counts of any size take one instruction, which is a little slower.
        if (parsed.hasReference || (max === Infinity ? min : max) > 8) {
          runs.push(add(Op.RUN, set, min, max === Infinity ? -1 : max, g));
          return;
        }
        for (let i = 0; i < min; i++) add(Op.CHAR, set);
        if (max === Infinity) add(Op.STAR, set, 0, 0, g);
        const splits: number[] = [];
        for (let i = min; i < max && max !== Infinity; i++) {
          splits.push(add(Op.SPLIT, 0, 0, 0, g));
          add(Op.CHAR, set);
        }
        for (const split of splits) y[split] = op.length;
        return;
      }
      const forget = keepGroups && node.endGroup > node.firstGroup;
      const once = () => {
        if (forget) add(Op.RESET, node.firstGroup, node.endGroup);
        emit(body);
      };
      for (let i = 0; i < min; i++) {
        const before = op.length;
        once();
        if (op.length === before) break; // Nothing to repeat, such as (?:)
      }
      const exits: number[] = [];
      // A repetition that always reads something needs no check that it did, but for the way back of an endless one.
      const checked = max === Infinity || leastWidth(body, widths) === 0;
      for (let i = 0; i < (max === Infinity ? 1 : max - min); i++) {
        if (!checked) {
          exits.push(add(Op.SPLIT, 0, 0, 0, first ? 1 : 0));
          once();
          continue;
        }
        const start = add(Op.REPEAT, 0, 0, 0, first ? 1 : 0);
        depth++;
        once();
        add(Op.END, max === Infinity ? start : -1);
        depth--;
        exits.push(start);
      }
      for (const start of exits) y[start] = op.length;
    };

    emit(root);
    add(Op.MATCH);

    const runNumbers = new Int32Array(op.length);
    runs.forEach((pc, run) => (runNumbers[pc] = run));

    const whatFollows = (run: number): Follow | undefined => {
      const follow: Follow = { facts: [], set: -1, reference: -1 };
      const saved = new Set<number>();
      for (let pc = run + 1; ; pc++) {
        if (op[pc] === Op.SAVE) saved.add(x[pc]! >> 1);
        else if (op[pc] === Op.JUMP) pc = y[pc]! - 1;
        else if (op[pc] === Op.FACT) follow.facts.push(x[pc]!, y[pc]!);
        else {
          if (op[pc] === Op.CHAR || (op[pc] === Op.RUN && y[pc])) follow.set = x[pc]!;
          // Not a group that ends with this RUN: its text is another one for each length.
          else if (op[pc] === Op.REFERENCE && !references[x[pc]!]!.ignoreCase && !references[x[pc]!]!.groups.some((group) => saved.has(group))) follow.reference = x[pc]!;
          break;
        }
      }
      return follow.facts.length || follow.set >= 0 || follow.reference >= 0 ? follow : undefined;
    };
    const follows: Program["follows"] = [];
    if (parsed.hasReference) for (const run of runs) follows[run] = whatFollows(run);

    // Where each instruction's bytes are in a state.
    let width = 0;
    let stepCost = PER_STATE;
    const at = new Int32Array(op.length);
    const fresh = new Int32Array(op.length).fill(-1);
    for (let pc = 0; pc < op.length; pc++) {
      at[pc] = width;
      width++;
      stepCost += PER_INSTRUCTION;
      if (inside[pc]) {
        fresh[pc] = width++;
        stepCost += PER_INSTRUCTION;
      }
    }
    return {
      direction,
      op: Uint8Array.from(op),
      x: Int32Array.from(x),
      y: Int32Array.from(y),
      z: Int32Array.from(z),
      greedy: Uint8Array.from(greedy),
      at,
      fresh,
      width: (width + 3) & ~3,
      facts,
      looks: [...usedLooks],
      runs,
      runNumbers,
      runBase: 0,
      hasFresh: inside.includes(true),
      follows,
      stepCost,
      automaton: undefined,
    };
  }

  const main = program(parsed.root, 1);
  let runs = 0;
  for (const each of [main, ...looks.map((look) => look.program)]) {
    each.runBase = runs;
    runs += each.runs.length;
  }

  // Classes of characters: cut the characters wherever a set starts or ends, then tell the pieces apart by their sets.
  const cuts = new Set([0]);
  for (const set of sets) for (let i = 0; i < set.length; i += 2) cuts.add(set[i]!).add(set[i + 1]! + 1);
  cuts.delete(0x10000);
  const bounds = Int32Array.from(cuts).sort();
  const pieces = new Uint16Array(bounds.length);
  let classCount = 1;
  let pieceWork = 0;
  for (const set of sets) {
    const split = new Map<number, number>();
    let piece = 0;
    for (let i = 0; i < set.length; i += 2) {
      piece = lastAtMost(bounds, set[i]!);
      for (; piece < bounds.length && bounds[piece]! <= set[i + 1]!; piece++) {
        pieceWork++;
        const old = pieces[piece]!;
        let id = split.get(old);
        if (id === undefined) split.set(old, (id = classCount++));
        pieces[piece] = id;
      }
    }
  }
  // The numbers that are left, without gaps.
  const left = new Map<number, number>();
  for (let piece = 0; piece < pieces.length; piece++) {
    let id = left.get(pieces[piece]!);
    if (id === undefined) left.set(pieces[piece]!, (id = left.size));
    pieces[piece] = id;
  }
  classCount = left.size;
  if (classCount >= MAX_CLASSES) throw new PatternWorkError();
  const members = new Uint8Array(sets.length * classCount);
  sets.forEach((set, id) => {
    for (let i = 0; i < set.length; i += 2) {
      for (let piece = lastAtMost(bounds, set[i]!); piece < bounds.length && bounds[piece]! <= set[i + 1]!; piece++) members[id * classCount + pieces[piece]!] = 1;
    }
  });
  const classes = new Uint16Array(256);
  for (let unit = 0; unit < 256; unit++) classes[unit] = pieces[lastAtMost(bounds, unit)]!;

  return {
    groups: parsed.groups,
    names: parsed.names,
    program: main,
    looks,
    hasReference: parsed.hasReference,
    references,
    classes,
    bounds,
    boundClasses: pieces,
    classCount,
    members,
    cost: 12_000 + src.length * 100 + total * 60 + pieceWork * 60 + parsed.caseWork * 60,
    owner: undefined,
  };
}

function lastAtMost(sorted: Int32Array, value: number): number {
  let low = 0;
  let high = sorted.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (sorted[middle]! <= value) low = middle;
    else high = middle - 1;
  }
  return low;
}

// --- States -----------------------------------------------------------------------------------

/** Symbols fit in 14 bits, states in 17: together the key of a transition, a positive 32-bit integer. */
const SYMBOL_BITS = 14;
const STATE_BITS = 17;
/** An automaton that grows larger than this is dropped after use. */
const KEPT_BYTES = 1 << 16;
const KEPT_TRANSITIONS = 1 << 11;
/** The same for the symbols it has numbered, about 50 bytes each. */
const KEPT_SYMBOLS = 1 << 11;
const KEPT_PATTERNS = 100;
/**
 * What one cell may add, so that numbers never outgrow their bits: with what earlier cells left, they still fit. The
 * work would allow more only with many texts that all differ in what the pattern asks.
 */
const CELL_SYMBOLS = (1 << SYMBOL_BITS) - KEPT_SYMBOLS;
const CELL_TRANSITIONS = (1 << STATE_BITS) - KEPT_TRANSITIONS - 2;

/** The states of a program met so far, and which one follows from which. */
class Automaton {
  pool: Uint8Array;
  words: Int32Array;
  count = 0;
  private readonly byHash = new Map<number, number>();
  /** States with the same hash, chained. */
  private readonly sameHash: number[] = [];
  // Transitions, as a hash table with open addressing.
  private keys = new Int32Array(64).fill(-1);
  private targets = new Int32Array(64);
  /** Cell that last used a transition, for the account of the work. */
  private stamps = new Int32Array(64);
  private used = 0;
  private cell = 0;
  /** Transitions this cell has used. */
  private usedByCell = 0;
  /**
   * Symbols of patterns that look around or count, in steps: earlier symbol and 16 more facts, to symbol. With the cell
   * that last used each symbol, and how many this cell has used.
   */
  private readonly refined: { numbers: Map<number, number>; cells: number[]; usedByCell: number }[] = [];
  private symbols = 0;
  private symbolsByCell = 0;

  constructor(private readonly width: number) {
    this.pool = new Uint8Array(width * 16);
    this.words = new Int32Array(this.pool.buffer);
    this.intern(); // State 0: nothing can succeed, for what is outside the text.
  }

  /** To drop before a cell starts to use it: whatever that cell does is counted the same. */
  get large() {
    return this.used > KEPT_TRANSITIONS || this.used * this.width > KEPT_BYTES || this.symbols > KEPT_SYMBOLS;
  }

  /** To drop although the cell goes on: decided by what this cell did alone, since it pays again for what is dropped. */
  get largeForCell() {
    return this.usedByCell > KEPT_TRANSITIONS || this.usedByCell * this.width > KEPT_BYTES || this.symbolsByCell > KEPT_SYMBOLS;
  }

  newCell() {
    this.cell++;
    this.usedByCell = 0;
    this.symbolsByCell = 0;
    for (const step of this.refined) step.usedByCell = 0;
  }

  /** A symbol told apart further by up to 16 facts. */
  refine(level: number, symbol: number, bits: number, work: PatternWork): number {
    const step = (this.refined[level] ??= { numbers: new Map(), cells: [], usedByCell: 0 });
    const key = symbol * 0x10000 + bits;
    let refined = step.numbers.get(key);
    if (refined !== undefined && step.cells[refined] === this.cell) return refined;
    // New to this cell, numbered before or not.
    spend(work, PER_SYMBOL);
    if (++step.usedByCell > CELL_SYMBOLS) throw new PatternWorkError();
    this.symbolsByCell++;
    if (refined === undefined) {
      step.numbers.set(key, (refined = step.numbers.size));
      this.symbols++;
    }
    step.cells[refined] = this.cell;
    return refined;
  }

  private countTransition() {
    if (++this.usedByCell > CELL_TRANSITIONS) throw new PatternWorkError();
  }

  /** Room for one more state, at the end of the pool. */
  reserve(): number {
    const start = this.count * this.width;
    if (start + this.width > this.pool.length) {
      const pool = new Uint8Array(this.pool.length * 2);
      pool.set(this.pool);
      this.pool = pool;
      this.words = new Int32Array(pool.buffer);
    }
    return start;
  }

  /** Number of the state written at the end of the pool, which is kept if it is new. */
  intern(): number {
    const { words } = this;
    const size = this.width >> 2;
    const start = this.count * size;
    let hash = 0;
    for (let i = 0; i < size; i++) {
      hash = Math.imul(hash ^ words[start + i]!, 0x9e3779b1);
      hash ^= hash >>> 15;
    }
    const first = this.byHash.get(hash);
    for (let state = first ?? -1; state >= 0; state = this.sameHash[state]!) {
      let i = 0;
      while (i < size && words[state * size + i] === words[start + i]) i++;
      if (i === size) return state;
    }
    this.sameHash.push(first ?? -1);
    this.byHash.set(hash, this.count);
    return this.count++;
  }

  /** Slot of a transition in the table, taken or free. */
  private slot(key: number): number {
    const mask = this.keys.length - 1;
    let slot = (Math.imul(key, 0x9e3779b1) >>> 12) & mask;
    while (this.keys[slot] !== key && this.keys[slot] !== -1) slot = (slot + 1) & mask;
    return slot;
  }

  /** State that follows, if it is known and this cell has used it before. -1 otherwise. */
  next(key: number): number {
    const slot = this.slot(key);
    return this.keys[slot] === key && this.stamps[slot] === this.cell ? this.targets[slot]! : -1;
  }

  /** The same without regard to the cell, for which it counts as used from now on. */
  known(key: number): number {
    const slot = this.slot(key);
    if (this.keys[slot] !== key) return -1;
    this.stamps[slot] = this.cell;
    this.countTransition();
    return this.targets[slot]!;
  }

  learn(key: number, target: number) {
    this.countTransition();
    if (this.used * 2 >= this.keys.length) {
      const { keys, targets, stamps } = this;
      this.keys = new Int32Array(keys.length * 4).fill(-1);
      this.targets = new Int32Array(keys.length * 4);
      this.stamps = new Int32Array(keys.length * 4);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] === -1) continue;
        const slot = this.slot(keys[i]!);
        this.keys[slot] = keys[i]!;
        this.targets[slot] = targets[i]!;
        this.stamps[slot] = stamps[i]!;
      }
    }
    const slot = this.slot(key);
    this.keys[slot] = key;
    this.targets[slot] = target;
    this.stamps[slot] = this.cell;
    this.used++;
  }
}

// --- A text -----------------------------------------------------------------------------------

/** Class and simple facts of each place, reused from one text to the next: matching is never interrupted. */
const EDGE = 0xffff;
let unitClasses = new Uint16Array(256);
let symbols = new Int32Array(256);
/** State of each place, for the pattern (0) and each of its looks. */
const stateBuffers: Int32Array[] = [];
/**
 * For each RUN of the pattern being followed, one after the other, by place in reading order: the nearest place from there on, over characters
 * of its set only, where the instruction after it can succeed.
 */
let nearest = new Int32Array(256);
/** Whether each RUN can read one or more characters at the place being computed. */
const runHolds: boolean[] = [];
const NOWHERE = 0x7fffffff;

function scratch(buffers: Int32Array[], index: number, size: number): Int32Array {
  let buffer = buffers[index];
  if (!buffer || buffer.length < size) buffers[index] = buffer = new Int32Array(Math.max(size, 256));
  return buffer;
}

const isWord = (unit: number) => (unit >= 97 && unit <= 122) || (unit >= 48 && unit <= 57) || (unit >= 65 && unit <= 90) || unit === 95;
const isLineEnd = (unit: number) => unit === 10 || unit === 13 || unit === 0x2028 || unit === 0x2029;

/** Whether a fact of FACT_KINDS holds just before the character at `place`. */
function factHolds(text: string, place: number, fact: number): boolean {
  switch (fact) {
    case 0:
      return place === 0;
    case 1:
      return place === text.length;
    case 2:
      return place === 0 || isLineEnd(text.charCodeAt(place - 1));
    case 3:
      return place === text.length || isLineEnd(text.charCodeAt(place));
    default:
      return (place > 0 && isWord(text.charCodeAt(place - 1))) !== (place < text.length && isWord(text.charCodeAt(place)));
  }
}

const NO_GROUPS: Int32Array = new Int32Array(0);

/** One text against one pattern. */
class Reading {
  /** Where a match from the last call to `find` ends, and its groups (start and end each, -1 for none). */
  end = 0;
  private readonly classes: Uint16Array;
  /** See `reach`. */
  private spans: Int32Array = NO_GROUPS;

  constructor(
    private readonly pattern: Pattern,
    private readonly text: string,
    private readonly work: PatternWork,
    readonly groups: Int32Array = NO_GROUPS,
  ) {
    const { classes, bounds, boundClasses } = pattern;
    const n = text.length;
    if (unitClasses.length < n) unitClasses = new Uint16Array(Math.max(n, unitClasses.length * 2));
    this.classes = unitClasses;
    spend(work, PER_CALL + n * PER_CHARACTER);
    for (let i = 0; i < n; i++) {
      const unit = text.charCodeAt(i);
      this.classes[i] = unit < 256 ? classes[unit]! : boundClasses[lastAtMost(bounds, unit)]!;
    }
    if (pattern.hasReference) {
      this.spans = new Int32Array((pattern.members.length / pattern.classCount) * 4);
      return;
    }
    pattern.looks.forEach((look, i) => this.sweep(look.program, i + 1));
    this.sweep(pattern.program, 0);
  }

  private lookHolds(look: number, place: number): boolean {
    const { program } = this.pattern.looks[look]!;
    return program.automaton!.pool[stateBuffers[look + 1]![place]! * program.width] === 1;
  }

  /** Finds the state of every place for a program. */
  private sweep(program: Program, buffer: number) {
    const { text, classes } = this;
    const n = text.length;
    const { direction, facts, looks, runs, x, y, z, at, width } = program;
    const asked = Math.ceil(looks.length / 16) + Math.ceil(runs.length / 16);
    spend(this.work, (n + 1) * (PER_CHARACTER + (facts ? PER_FACT : 0) + asked * PER_LOOKUP + looks.length * PER_LOOK + runs.length * PER_RUN));
    const automaton = (program.automaton ??= new Automaton(width));
    const states = scratch(stateBuffers, buffer, n + 1);
    if (symbols.length < n + 1) symbols = new Int32Array(Math.max(n + 1, symbols.length * 2));

    // The symbol of a place: the character read from there on, and the facts the pattern asks for.
    const none = this.pattern.classCount;
    for (let place = 0; place <= n; place++) {
      const read = direction === 1 ? place : place - 1;
      let symbol = (read >= 0 && read < n ? classes[read]! : none) << 5;
      if (facts) for (let fact = 0; fact < 5; fact++) if (facts & (1 << fact) && factHolds(text, place, fact)) symbol |= 1 << fact;
      symbols[place] = symbol;
    }
    let level = 0;
    for (let first = 0; first < looks.length; first += 16, level++) {
      const last = Math.min(first + 16, looks.length);
      for (let place = 0; place <= n; place++) {
        let bits = 0;
        for (let i = first; i < last; i++) bits = bits * 2 + (this.lookHolds(looks[i]!, place) ? 1 : 0);
        symbols[place] = automaton.refine(level, symbols[place]!, bits, this.work);
      }
    }

    const { members, classCount } = this.pattern;
    const lengths = runs.map(() => 0);
    // Where the places of its first RUN start. The programs of a pattern are swept in another order than they are numbered.
    const near = program.runBase * (n + 2);
    const needed = near + runs.length * (n + 2);
    if (nearest.length < needed) {
      const larger = new Int32Array(Math.max(needed, nearest.length * 2));
      larger.set(nearest);
      nearest = larger;
    }
    for (let run = 1; run <= runs.length; run++) nearest[near + run * (n + 2) - 1] = NOWHERE;
    let state = 0;
    // `order` is the place in reading order, from the end.
    for (let order = n; order >= 0; order--) {
      const place = direction === 1 ? order : n - order;
      let symbol = symbols[place]!;
      if (runs.length) {
        const read = direction === 1 ? place : place - 1;
        let bits = 0;
        for (let run = 0; run < runs.length; run++) {
          const pc = runs[run]!;
          const length = (lengths[run] = order < n && members[x[pc]! * classCount + classes[read]!] ? lengths[run]! + 1 : 0);
          const least = y[pc]! || 1;
          runHolds[run] = length >= least && nearest[near + run * (n + 2) + order + least]! <= (z[pc] === -1 ? n : order + z[pc]!);
          bits = bits * 2 + (runHolds[run] ? 1 : 0);
          if (run % 16 === 15 || run === runs.length - 1) {
            symbol = automaton.refine(level + (run >> 4), symbol, bits, this.work);
            bits = 0;
          }
        }
      }
      const key = (state << SYMBOL_BITS) | symbol;
      let next = automaton.next(key);
      if (next < 0) {
        spend(this.work, program.stepCost);
        next = automaton.known(key);
        if (next < 0) {
          next = this.step(program, automaton, state, place);
          automaton.learn(key, next);
        }
      }
      states[place] = state = next;
      for (let run = 0; run < runs.length; run++) {
        const succeeds = automaton.pool[state * width + at[runs[run]! + 1]!] === 1;
        const here = near + run * (n + 2) + order;
        nearest[here] = succeeds ? order : lengths[run] ? nearest[here + 1]! : NOWHERE;
      }
    }
  }

  /** Computes the state of a place from the state of the place that follows it in reading order. */
  private step(program: Program, automaton: Automaton, following: number, place: number): number {
    const { op, x, y, at, fresh, direction, width, runNumbers } = program;
    const { members, classCount } = this.pattern;
    const cur = automaton.reserve();
    const { pool } = automaton;
    const after = following * width;
    const read = direction === 1 ? place : place - 1;
    const charClass = read >= 0 && read < this.text.length ? this.classes[read]! : EDGE;
    const can = (set: number) => charClass !== EDGE && members[set * classCount + charClass] === 1;
    const fact = (id: number) => (id < FACT_KINDS.length ? factHolds(this.text, place, id) : this.lookHolds(id - FACT_KINDS.length, place));
    pool.fill(0, cur, cur + width);

    // Fresh ones first: the others can depend on them at the same place, never the other way round.
    for (let pass = program.hasFresh ? 0 : 1; pass < 2; pass++) {
      const where = pass === 0 ? fresh : at;
      for (let pc = op.length - 1; pc >= 0; pc--) {
        const to = where[pc]!;
        if (to < 0) continue;
        let yes: number | boolean = 0;
        switch (op[pc]) {
          case Op.MATCH:
            yes = 1;
            break;
          case Op.CHAR:
            yes = can(x[pc]!) && pool[after + at[pc + 1]!]!;
            break;
          case Op.STAR:
            yes = pool[cur + where[pc + 1]!]! || (can(x[pc]!) && pool[after + at[pc]!]!);
            break;
          case Op.RUN:
            yes = (y[pc] === 0 && pool[cur + where[pc + 1]!]!) || runHolds[runNumbers[pc]!]!;
            break;
          case Op.SPLIT:
            yes = pool[cur + where[pc + 1]!]! || pool[cur + where[y[pc]!]!]!;
            break;
          case Op.JUMP:
            yes = pool[cur + where[y[pc]!]!]!;
            break;
          case Op.SAVE:
          case Op.RESET:
            yes = pool[cur + where[pc + 1]!]!;
            break;
          case Op.FACT:
            yes = pool[cur + where[pc + 1]!]! && fact(x[pc]!) === (y[pc] === 1);
            break;
          case Op.LOOK:
            yes = pool[cur + where[pc + 1]!]! && this.lookHolds(x[pc]!, place) === (y[pc] === 1);
            break;
          case Op.REPEAT:
            yes = pool[cur + where[y[pc]!]!]! || pool[cur + fresh[pc + 1]!]!;
            break;
          case Op.END:
            // After a repetition: out, or for one without a maximum, another one.
            if (pass === 1) yes = pool[cur + at[pc + 1]!]! || (x[pc]! >= 0 && pool[cur + fresh[x[pc]! + 1]!]!);
            break;
        }
        if (yes) pool[cur + to] = 1;
      }
    }
    return automaton.intern();
  }

  /** The first place from `from` on where a match starts, or -1. Its end and groups are then known. */
  find(from: number): number {
    const { text, pattern } = this;
    if (pattern.hasReference) {
      for (let place = from; place <= text.length; place++) {
        spend(this.work, PER_STEP);
        this.groups.fill(-1);
        const end = this.attempt(pattern.program, place);
        if (end >= 0) {
          this.end = end;
          return place;
        }
      }
      return -1;
    }
    const { program } = pattern;
    const { pool } = program.automaton!;
    const states = stateBuffers[0]!;
    for (let place = from; place <= text.length; place++) {
      if (!pool[states[place]! * program.width]) continue;
      this.groups.fill(-1);
      this.end = this.follow(program, 0, place);
      return place;
    }
    return -1;
  }

  /** Reads a match that is known to exist, and returns its end. */
  private follow(program: Program, buffer: number, from: number): number {
    const { op, x, y, z, greedy, at, fresh, direction, width } = program;
    const { members, classCount } = this.pattern;
    const { groups, classes, work } = this;
    const n = this.text.length;
    const states = stateBuffers[buffer]!;
    const { pool } = program.automaton!;
    let place = from;
    let base = states[place]! * width;
    let where = at;
    let steps = 0;
    for (let pc = 0; op[pc] !== Op.MATCH;) {
      if (++steps > 1000) {
        spend(work, steps * PER_STEP);
        steps = 0;
      }
      switch (op[pc]) {
        case Op.CHAR:
          place += direction;
          base = states[place]! * width;
          where = at;
          pc++;
          break;
        case Op.STAR: {
          const row = x[pc]! * classCount;
          while (greedy[pc] || !pool[base + where[pc + 1]!]) {
            const next = place + direction;
            if (next < 0 || next > n || !members[row + classes[direction === 1 ? place : next]!]) break;
            const following = states[next]! * width;
            if (!pool[following + at[pc]!]) break;
            place = next;
            base = following;
            where = at;
            steps++;
          }
          pc++;
          break;
        }
        case Op.RUN: {
          const near = (program.runBase + program.runNumbers[pc]!) * (n + 2);
          const row = x[pc]! * classCount;
          let order = direction === 1 ? place : n - place;
          const last = z[pc] === -1 ? n : order + z[pc]!;
          // The least number of characters, then on for as long as there is a place further on to leave from.
          const least = order + y[pc]!;
          while (order < least || greedy[pc] || !pool[base + where[pc + 1]!]) {
            if (order >= least && (order >= last || nearest[near + order + 1]! > last || !members[row + classes[direction === 1 ? place : place - 1]!])) break;
            order++;
            place += direction;
            base = states[place]! * width;
            where = at;
            steps++;
          }
          pc++;
          break;
        }
        case Op.SPLIT:
          if (greedy[pc]) pc = pool[base + where[pc + 1]!] ? pc + 1 : y[pc]!;
          else pc = pool[base + where[y[pc]!]!] ? y[pc]! : pc + 1;
          break;
        case Op.JUMP:
          pc = y[pc]!;
          break;
        case Op.SAVE:
          if (groups.length) groups[x[pc]!] = place;
          pc++;
          break;
        case Op.RESET:
          if (groups.length) groups.fill(-1, x[pc]! * 2, y[pc]! * 2);
          pc++;
          break;
        case Op.LOOK:
          spend(work, steps * PER_STEP);
          steps = 0;
          this.follow(this.pattern.looks[x[pc]!]!.program, x[pc]! + 1, place);
          pc++;
          break;
        case Op.REPEAT: {
          const again = pool[base + fresh[pc + 1]!] === 1;
          if (again && (greedy[pc] || !pool[base + where[y[pc]!]!])) {
            where = fresh;
            pc++;
          } else pc = y[pc]!;
          break;
        }
        case Op.END:
          pc = x[pc]! >= 0 ? x[pc]! : pc + 1;
          break;
        default:
          pc++;
      }
    }
    spend(work, (steps + 1) * PER_STEP);
    return place;
  }

  // --- With references --------------------------------------------------------------------------

  /**
   * How many characters of a set can be read from a place on. For each set and direction, the start and end of the last
   * such stretch are kept, so that going through its places doesn't read it again from each.
   */
  private reach(set: number, place: number, direction: 1 | -1): number {
    const { spans, classes } = this;
    const { members, classCount } = this.pattern;
    const row = set * classCount;
    const kept = set * 4 + (direction === 1 ? 0 : 2);
    if (place < spans[kept]! || place > spans[kept + 1]! || !spans[kept + 1]) {
      let end = place;
      if (direction === 1) while (end < this.text.length && members[row + classes[end]!]) end++;
      else while (end > 0 && members[row + classes[end - 1]!]) end--;
      spend(this.work, Math.abs(end - place) * PER_READ);
      spans[kept] = Math.min(place, end);
      spans[kept + 1] = Math.max(place, end);
    }
    return direction === 1 ? spans[kept + 1]! - place : place - spans[kept]!;
  }

  /** The last of the groups that has a text, or -1. */
  private referred(reference: number): number {
    const { groups } = this;
    let found = -1;
    for (const group of this.pattern.references[reference]!.groups) if (groups[group * 2]! >= 0 && groups[group * 2 + 1]! >= 0) found = group;
    return found;
  }

  /** From `count` to `last` characters read from `start` on: the first number after which what follows can match, or -1. */
  private nextCount(follow: Follow, start: number, count: number, last: number, direction: 1 | -1): number {
    const { text, classes, work, groups } = this;
    const { members, classCount } = this.pattern;
    const step = count <= last ? 1 : -1;
    // The character that is read after so many, and the one where to stop.
    const move = step * direction;
    const first = start + count * direction - (direction === 1 ? 0 : 1);
    let from = first;
    let stop = first + (last - count + step) * direction;
    const row = follow.set * classCount;
    if (follow.set >= 0) {
      // Only the first and the last one can be beyond the text, where there is no character.
      if (from < 0 || from >= text.length) from += move;
      if (from !== stop && (stop - move < 0 || stop - move >= text.length)) stop -= move;
    }
    const group = follow.reference >= 0 ? this.referred(follow.reference) : -1;
    const known = group >= 0 && groups[group * 2] !== groups[group * 2 + 1];
    const unit = known ? text.charCodeAt(direction === 1 ? groups[group * 2]! : groups[group * 2 + 1]! - 1) : 0;
    for (let read = from; read !== stop; read += move) {
      from = read;
      if (follow.set >= 0) {
        while (read !== stop && !members[row + classes[read]!]) read += move;
      } else if (known) while (read !== stop && text.charCodeAt(read) !== unit) read += move;
      spend(work, PER_STEP + Math.abs(read - from) * PER_READ);
      if (read === stop) break;
      let holds = true;
      for (let i = 0; i < follow.facts.length && holds; i += 2) {
        spend(work, PER_STEP);
        holds = factHolds(text, read + (direction === 1 ? 0 : 1), follow.facts[i]!) === (follow.facts[i + 1] === 1);
      }
      if (holds) return count + Math.abs(read - first) * step;
    }
    return -1;
  }

  /** Tries a program from a place, choice by choice as JavaScript does. Returns the end of the match, or -1. */
  private attempt(program: Program, from: number): number {
    const { op, x, y, z, greedy, direction, follows } = program;
    const { text, groups, work, pattern, classes } = this;
    const { members, classCount } = pattern;
    /**
     * What to come back to, four numbers each: place, fresh, characters read, and the instruction (plus their number for
     * a RUN to go on with). Or a group to restore: its value, and -1 - its slot.
     */
    const back: number[] = [];
    let place = from;
    let fresh = 0;
    let pc = 0;
    const set = (slot: number, value: number) => {
      if (groups[slot] === value) return;
      back.push(0, 0, groups[slot]!, -1 - slot);
      groups[slot] = value;
    };
    for (;;) {
      spend(work, PER_STEP);
      let failed = false;
      switch (op[pc]) {
        case Op.MATCH:
          return place;
        case Op.NEVER:
          failed = true;
          break;
        case Op.CHAR: {
          const read = direction === 1 ? place : place - 1;
          if (read >= 0 && read < text.length && members[x[pc]! * classCount + classes[read]!]) {
            place += direction;
            fresh = 0;
            pc++;
          } else failed = true;
          break;
        }
        case Op.RUN: {
          const min = y[pc]!;
          const max = Math.min(this.reach(x[pc]!, place, direction), z[pc] === -1 ? Infinity : z[pc]!);
          if (max < min) {
            failed = true;
            break;
          }
          const count = greedy[pc] ? max : min;
          if (max > min) back.push(place, fresh, count, pc + op.length);
          place += count * direction;
          if (count) fresh = 0;
          pc++;
          break;
        }
        case Op.SPLIT:
          back.push(place, fresh, 0, greedy[pc] ? y[pc]! : pc + 1);
          if (greedy[pc]) pc++;
          else pc = y[pc]!;
          break;
        case Op.JUMP:
          pc = y[pc]!;
          break;
        case Op.SAVE:
          set(x[pc]!, place);
          pc++;
          break;
        case Op.RESET:
          spend(work, (y[pc]! - x[pc]!) * PER_STEP);
          for (let slot = x[pc]! * 2; slot < y[pc]! * 2; slot++) set(slot, -1);
          pc++;
          break;
        case Op.FACT:
          if (factHolds(text, place, x[pc]!) === (y[pc] === 1)) pc++;
          else failed = true;
          break;
        case Op.LOOK: {
          const before = groups.slice();
          spend(work, groups.length);
          const holds = this.attempt(pattern.looks[x[pc]!]!.program, place) >= 0;
          if (holds && y[pc] === 1) {
            // The look around isn't tried again, but its groups are undone with the rest.
            for (let slot = 0; slot < groups.length; slot++) if (groups[slot] !== before[slot]) back.push(0, 0, before[slot]!, -1 - slot);
            pc++;
          } else {
            groups.set(before);
            if (holds || y[pc] === 1) failed = true;
            else pc++;
          }
          break;
        }
        case Op.REPEAT:
          if (greedy[pc]) {
            back.push(place, fresh, 0, y[pc]!);
            fresh = 1;
            pc++;
          } else {
            back.push(place, 1, 0, pc + 1);
            pc = y[pc]!;
          }
          break;
        case Op.END:
          if (fresh) failed = true;
          else pc = x[pc]! >= 0 ? x[pc]! : pc + 1;
          break;
        case Op.REFERENCE: {
          const reference = pattern.references[x[pc]!]!;
          const group = this.referred(x[pc]!);
          const start = group < 0 ? 0 : groups[group * 2]!;
          const length = group < 0 ? 0 : groups[group * 2 + 1]! - start;
          const other = direction === 1 ? place : place - length;
          spend(work, length + reference.groups.length);
          if (other < 0 || other + length > text.length) failed = true;
          for (let i = 0; i < length && !failed; i++) {
            const a = text.charCodeAt(start + i);
            const b = text.charCodeAt(other + i);
            if (a !== b && !(reference.ignoreCase && foldCase(a) === foldCase(b))) failed = true;
          }
          if (failed) break;
          place += length * direction;
          if (length) fresh = 0;
          pc++;
          break;
        }
      }
      if (!failed) continue;
      for (;;) {
        if (!back.length) return -1;
        const to = back.pop()!;
        const count = back.pop()!;
        const wasFresh = back.pop()!;
        const start = back.pop()!;
        if (to < 0) {
          groups[-1 - to] = count;
          spend(work, 1);
          continue;
        }
        place = start;
        fresh = wasFresh;
        pc = to;
        if (to < op.length) break;
        // A RUN with fewer characters, or more if it prefers few. Numbers after which it can't go on are left out.
        pc = to - op.length;
        const last = greedy[pc] ? y[pc]! : Math.min(this.reach(x[pc]!, start, direction), z[pc] === -1 ? Infinity : z[pc]!);
        let next = greedy[pc] ? count - 1 : count + 1;
        const follow = follows[pc];
        if (follow) next = this.nextCount(follow, start, next, last, direction);
        if (next < 0) continue;
        if (next !== last) back.push(start, wasFresh, next, to);
        place = start + next * direction;
        if (next) fresh = 0;
        pc++;
        break;
      }
    }
  }
}

// --- For formulas -----------------------------------------------------------------------------

const prepared = new Map<string, Pattern>();
const programs = (pattern: Pattern) => [pattern.program, ...pattern.looks.map((look) => look.program)];

/**
 * The pattern for a cell. What a cell pays must not depend on earlier cells, nor on whether a column it reads is computed
 * meanwhile, so a pattern in use by a cell that isn't done is prepared again instead of being shared.
 */
function patternFor(src: string, captures: boolean, work: PatternWork): Pattern {
  const key = (captures ? "+" : "-") + src;
  const used = (work.patterns ??= new Map());
  let pattern = used.get(key);
  if (pattern) return pattern;
  pattern = prepared.get(key);
  if (!pattern || (pattern.owner && !pattern.owner.done)) {
    pattern = compile(src, captures);
    if (prepared.size >= KEPT_PATTERNS) prepared.delete(prepared.keys().next().value!); // The oldest.
    prepared.set(key, pattern);
  }
  spend(work, pattern.cost);
  pattern.owner = work;
  used.set(key, pattern);
  for (const program of programs(pattern)) {
    if (program.automaton?.large) program.automaton = undefined;
    program.automaton?.newCell();
  }
  return pattern;
}

function read<T>(src: string, text: string, captures: boolean, work: PatternWork, use: (reading: Reading, pattern: Pattern) => T): T {
  // What the pattern may take is set apart: to prepare it, all that is left for patterns, and to use it, a part of that.
  const before = work.left;
  const all = Math.min(before, work.patternsLeft);
  let apart = before - all;
  work.left = all;
  try {
    const pattern = patternFor(src, captures, work);
    const more = Math.max(0, work.left - CALL_WORK);
    work.left -= more;
    apart += more;
    try {
      const groups = captures || pattern.hasReference ? new Int32Array((pattern.groups + 1) * 2) : undefined;
      return use(new Reading(pattern, text, work, groups), pattern);
    } finally {
      for (const program of programs(pattern)) if (program.automaton?.largeForCell) program.automaton = undefined;
    }
  } finally {
    work.left += apart;
    work.patternsLeft -= before - work.left;
  }
}

/** Like `new RegExp(src).test(text)`. These functions throw PatternSyntaxError or PatternWorkError. */
export function patternTest(src: string, text: string, work: PatternWork): boolean {
  return read(src, text, false, work, (reading) => reading.find(0) >= 0);
}

/** Like `text.match(new RegExp(src, "g")) ?? []`. */
export function patternMatches(src: string, text: string, work: PatternWork): string[] {
  return read(src, text, false, work, (reading) => {
    const out: string[] = [];
    for (let from = 0; from <= text.length;) {
      const start = reading.find(from);
      if (start < 0) break;
      out.push(text.slice(start, reading.end));
      from = reading.end === start ? start + 1 : reading.end;
    }
    return out;
  });
}

type ReplacementPart = string | { from: "match" | "before" | "after" } | { groups: number[] };

/** Splits a replacement text at $&, $1, $<name>… as String.prototype.replace does. */
function replacementParts(replacement: string, groups: number, names: ReadonlyMap<string, number[]>): ReplacementPart[] {
  const parts: ReplacementPart[] = [];
  let literal = 0;
  let namesEnd = names.size > 0;
  for (let at = replacement.indexOf("$"); at >= 0 && at + 1 < replacement.length; at = replacement.indexOf("$", at)) {
    const c = replacement[at + 1]!;
    let part: ReplacementPart | undefined;
    let length = 2;
    if (c === "$") part = "$";
    else if (c === "&") part = { from: "match" };
    else if (c === "`") part = { from: "before" };
    else if (c === "'") part = { from: "after" };
    else if (c >= "0" && c <= "9") {
      const second = replacement[at + 2] ?? "";
      let group = Number(c);
      if (second >= "0" && second <= "9" && second !== "" && group * 10 + Number(second) <= groups && group * 10 + Number(second) > 0) {
        group = group * 10 + Number(second);
        length = 3;
      }
      if (group > 0 && group <= groups) part = { groups: [group] };
    } else if (c === "<" && namesEnd) {
      const end = replacement.indexOf(">", at + 2);
      if (end < 0) namesEnd = false; // No later one is closed either.
      else {
        part = { groups: names.get(replacement.slice(at + 2, end)) ?? [] };
        length = end + 1 - at;
      }
    }
    if (part === undefined) {
      at++;
      continue;
    }
    if (at > literal) parts.push(replacement.slice(literal, at));
    parts.push(part);
    at += length;
    literal = at;
  }
  if (literal < replacement.length) parts.push(replacement.slice(literal));
  return parts;
}

/** Like `text.replace(new RegExp(src, all ? "g" : ""), replacement)`. */
export function patternReplace(src: string, text: string, replacement: string, all: boolean, work: PatternWork): string {
  return read(src, text, /\$[\d<]/.test(replacement), work, (reading, pattern) => {
    let out = "";
    let copied = 0;
    let parts: ReplacementPart[] | undefined;
    const put = (piece: string) => {
      spend(work, PER_STEP + piece.length);
      out += piece;
    };
    for (let from = 0; from <= text.length;) {
      const start = reading.find(from);
      if (start < 0) break;
      const { end, groups } = reading;
      if (!parts) {
        spend(work, replacement.length);
        parts = replacementParts(replacement, pattern.groups, pattern.names);
      }
      if (start > copied) out += text.slice(copied, start);
      for (const part of parts) {
        if (typeof part === "string") put(part);
        else if ("groups" in part) {
          const group = part.groups.find((g) => groups[g * 2]! >= 0 && groups[g * 2 + 1]! >= 0);
          put(group === undefined ? "" : text.slice(groups[group * 2], groups[group * 2 + 1]));
        } else put(part.from === "match" ? text.slice(start, end) : part.from === "before" ? text.slice(0, start) : text.slice(end));
      }
      copied = end;
      if (!all) break;
      from = end === start ? start + 1 : end;
    }
    return copied || parts ? out + text.slice(copied) : text;
  });
}
