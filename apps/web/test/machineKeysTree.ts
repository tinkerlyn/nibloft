import { Fragment, isValidElement, type ReactElement, type ReactNode } from "react";

/*
 * A minimal stand-in for a DOM, since the web tests run without one: the view is a pure function of the controller's
 * state (no hooks), so its function components can be called to get a plain tree of elements, which tests search and
 * "operate" by calling the handlers a browser would call (click, change, submit). Anything that isn't a plain tag or a
 * function component (an icon) is left out.
 */

export interface El {
  tag: string;
  props: Record<string, any>;
  children: Item[];
}
export type Item = El | string;

export function expand(node: ReactNode): Item[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!isValidElement(node)) return [];
  const { type, props } = node as ReactElement<Record<string, any>>;
  if (type === Fragment) return expand(props.children);
  if (typeof type === "function") return expand((type as (p: unknown) => ReactNode)(props));
  if (typeof type === "string") return [{ tag: type, props, children: expand(props.children) }];
  return [];
}

export const isEl = (item: Item): item is El => typeof item !== "string";

export function text(item: Item | Item[]): string {
  if (Array.isArray(item)) return item.map(text).join("");
  return isEl(item) ? text(item.children) : item;
}

export function findAll(items: Item[], match: (el: El) => boolean): El[] {
  const found: El[] = [];
  const visit = (list: Item[]) => {
    for (const item of list) {
      if (!isEl(item)) continue;
      if (match(item)) found.push(item);
      visit(item.children);
    }
  };
  visit(items);
  return found;
}

export function find(items: Item[], match: (el: El) => boolean): El | undefined {
  return findAll(items, match)[0];
}

export function must(items: Item[], match: (el: El) => boolean, what: string): El {
  const el = find(items, match);
  if (!el) throw new Error(`Not found: ${what}`);
  return el;
}

/** The first button whose own text is `label` (exact, trimmed, whitespace collapsed) or whose aria-label is. */
export const button = (items: Item[], label: string) =>
  must(items, (el) => el.tag === "button" && (el.props["aria-label"] === label || text(el).replace(/\s+/g, " ").trim() === label), `button "${label}"`);

export const hasButton = (items: Item[], label: string) =>
  !!find(items, (el) => el.tag === "button" && (el.props["aria-label"] === label || text(el).replace(/\s+/g, " ").trim() === label));

/** The field (input, select) inside the <label> whose text contains `label`. */
export function field(items: Item[], label: string): El {
  const wrapper = must(
    items,
    (el) => el.tag === "label" && text(el).includes(label) && !!find(el.children, (c) => ["input", "select", "textarea"].includes(c.tag)),
    `field "${label}"`,
  );
  return must(wrapper.children, (c) => ["input", "select", "textarea"].includes(c.tag), `control of "${label}"`);
}

export const within = (items: Item[], match: (el: El) => boolean, what: string): Item[] => must(items, match, what).children;
export const byAttr =
  (name: string, value: unknown = true) =>
  (el: El) =>
    el.props[name] === value;

const event = (extra: Record<string, unknown> = {}) => ({ preventDefault() {}, stopPropagation() {}, ...extra });

export function click(el: El) {
  if (el.props.disabled) throw new Error(`Clicked a disabled ${el.tag}`);
  el.props.onClick?.(event());
}

export function change(el: El, value: string | boolean) {
  if (el.props.disabled) throw new Error(`Changed a disabled ${el.tag}`);
  const target = typeof value === "boolean" ? { checked: value, value: String(value) } : { value, checked: false };
  el.props.onChange?.(event({ target }));
}

export function submit(form: El) {
  form.props.onSubmit?.(event());
}
