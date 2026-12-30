import type { ReactNode } from "react";
import { Fragment, isValidElement, type ReactElement } from "react";
import { isEl, type El, type Item } from "./machineKeysTree";

/*
 * The tests of a component that keeps its own state, without a DOM: `reactHooks` stands in for React's hooks, and each
 * component's state is kept by where it stands. A test calls the handlers that a browser would call, as with machineKeysTree.
 */

interface Slots {
  values: unknown[];
  next: number;
}
let kept = new Map<string, Slots>();
let drawn = new Set<string>();
let here: Slots | null = null;
let stale = false;
let effects: (() => unknown)[] = [];

function slot<T>(first: () => T): { get: T; set: (value: T) => void } {
  const slots = here!;
  const at = slots.next++;
  if (!(at in slots.values)) slots.values[at] = first();
  return { get: slots.values[at] as T, set: (value) => void (slots.values[at] = value) };
}
const start = <T>(initial: T | (() => T)) => (typeof initial === "function" ? (initial as () => T)() : initial);
const useEffect = (run: () => unknown, deps?: unknown[]) => {
  const last = slot<unknown[] | undefined>(() => undefined);
  if (last.get && deps && deps.every((value, at) => Object.is(value, last.get![at]))) return;
  last.set(deps ?? []);
  effects.push(run);
};

export const reactHooks = {
  useState<T>(initial: T | (() => T)) {
    const state = slot(() => {
      const box = {
        value: start(initial),
        set(next: T | ((now: T) => T)) {
          const value = typeof next === "function" ? (next as (now: T) => T)(box.value) : next;
          if (!Object.is(value, box.value)) stale = true;
          box.value = value;
        },
      };
      return box;
    }).get;
    return [state.value, state.set] as const;
  },
  useRef: <T>(initial: T) => slot(() => ({ current: initial })).get,
  useId: () => slot(() => `id${kept.size}`).get,
  useEffect,
  useLayoutEffect: useEffect,
  useEffectEvent: <T>(run: T) => run,
  useCallback: <T>(run: T) => run,
  useMemo<T>(make: () => T, deps: unknown[]) {
    const last = slot<{ deps: unknown[]; made: T } | undefined>(() => undefined);
    if (last.get && deps.every((value, at) => Object.is(value, last.get!.deps[at]))) return last.get.made;
    const made = make();
    last.set({ deps, made });
    return made;
  },
  useContext: <T>(context: unknown) => (context as { _currentValue: T })._currentValue,
  useSyncExternalStore: <T>(_subscribe: unknown, get: () => T) => get(),
};

function expand(node: ReactNode, path: string): Item[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap((child, at) => expand(child as ReactNode, `${path}/${at}`));
  if (!isValidElement(node)) return [];
  const { type, props, key } = node as ReactElement<Record<string, any>>;
  const own = `${path}.${key ?? ""}`;
  if (type === Fragment) return expand(props.children, own);
  if (typeof type === "string") return [{ tag: type, props, children: expand(props.children, own) }];
  if (typeof type !== "function") return [];
  const name = `${own}<${type.name}>`;
  let slots = kept.get(name);
  if (!slots) kept.set(name, (slots = { values: [], next: 0 }));
  drawn.add(name);
  slots.next = 0;
  const outer = here;
  here = slots;
  const inner = (type as (p: unknown) => ReactNode)(props);
  here = outer;
  return expand(inner, name);
}

/** Draws `node` until nothing in it changes any more. */
export function draw(node: ReactNode): Item[] {
  for (let turn = 0; turn < 20; turn++) {
    stale = false;
    drawn = new Set();
    effects = [];
    const items = expand(node, "");
    for (const name of [...kept.keys()]) if (!drawn.has(name)) kept.delete(name);
    if (stale) continue;
    for (const run of effects) {
      const end = run();
      // React calls it when the component goes, and a page where that fails goes blank.
      if (end !== undefined && typeof end !== "function") throw new Error("An effect answers with something that is no clean-up.");
    }
    if (!stale) return items;
  }
  throw new Error("It never stops drawing.");
}
export const forget = () => void (kept = new Map());

/** With this attribute, and this value if one is given. */
export const having =
  (name: string, value?: unknown) =>
  (el: El): boolean =>
    name in el.props && (value === undefined || el.props[name] === value);
export { isEl };
