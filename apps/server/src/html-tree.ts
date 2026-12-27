import { CommentNode, HTMLElement, parse, TextNode, type Node } from "node-html-parser";

const OPTIONS = { comment: false, blockTextElements: { script: true, style: true, noscript: true }, parseNoneClosedTags: true };
/** An element added at the end of a page: the elements around it are the ones the page left open. */
const END = "nibloft-end";
/** Elements the library leaves where they are when the page doesn't close them. */
const KEPT_OPEN = new Set("plaintext textarea title iframe xmp noembed noframes script style noscript template math svg frameset".split(" "));
/** Elements inside one another that are read as such: more than pages have, and few enough to be read one inside the other. */
const MAX_NESTING = 200;

const elementsOf = (el: HTMLElement) => el.childNodes.filter((c) => c instanceof HTMLElement);

/**
 * The elements of an HTML page, as node-html-parser gives them, in a time proportional to the page's size. The library
 * moves the content of the elements a page leaves open out of each of them in turn, which takes minutes for a page
 * with thousands: here each part is moved once. Elements nested past MAX_NESTING give their text and their innermost
 * elements; `flattened` is told the text of each place where it happened.
 */
export function readHtml(html: string, flattened?: (text: string) => void): HTMLElement {
  // A comment the page doesn't end hides END: it is left out.
  const last =
    html.lastIndexOf("<!--") > html.lastIndexOf("-->") &&
    openElements(parse(html, { ...OPTIONS, comment: true }), () => true)
      .at(-1)!
      .childNodes.at(-1);
  if (last instanceof CommentNode) html = html.slice(0, last.range[0]);
  let root = parse(`${html}<${END}>`, OPTIONS);
  let open = openElements(root, (el) => el.rawTagName !== END);
  if (open.at(-1)?.rawTagName === END) {
    open.pop();
    open.at(-1)!.childNodes.pop();
  } else {
    // The page ends inside a tag or a script: what its last elements are written with tells whether they are closed.
    root = parse(html, OPTIONS);
    open = openElements(root, (el) => !el.isVoidElement && !/<\/[^<>]*>$|\/>$/.test(html.slice(...el.range)));
  }
  closeElements(open);

  let level = [root];
  for (let depth = 0; depth < MAX_NESTING && level.length; depth++) level = level.flatMap(elementsOf);
  for (const el of level) {
    if (!elementsOf(el).length) continue;
    el.childNodes = innermost(el);
    flattened?.(el.text);
  }
  return root;
}

/** The page and its last element, the last one in that, and so on, as long as `isOpen` says so (the first that isn't is included when it is END). */
function openElements(root: HTMLElement, isOpen: (el: HTMLElement) => boolean): HTMLElement[] {
  const open = [root];
  for (;;) {
    const last = open.at(-1)!.childNodes.at(-1);
    if (!(last instanceof HTMLElement)) return open;
    if (last.rawTagName === END) return [...open, last];
    if (!isOpen(last)) return open;
    open.push(last);
  }
}

/**
 * What the library does with the elements left open (`open`, from the page to the innermost): what they hold goes after
 * them in the element around them, and an element left open inside one of the same name closes that one.
 */
function closeElements(open: HTMLElement[]) {
  // What is moved, last part first.
  let moved: Node[][] = [];
  const settle = (el: HTMLElement) => {
    if (!moved.length) return;
    const nodes = moved.reverse().flat();
    for (const node of nodes) node.parentNode = el;
    el.childNodes = el.childNodes.concat(nodes);
    moved = [];
  };
  let i = open.length - 1;
  for (; i > 1; i--) {
    const last = open[i]!;
    if (KEPT_OPEN.has(last.rawTagName.toLowerCase())) {
      settle(last);
      continue;
    }
    const around = open[i - 1]!;
    around.childNodes.pop();
    moved.push(last.childNodes);
    if (last.tagName === around.tagName) {
      open[i - 2]!.childNodes.pop();
      moved.push([around]);
      i--;
    }
  }
  settle(open[Math.max(i, 0)]!);
}

/** The texts and the elements without elements inside an element, in their order, with a space where another one was opened or closed. */
function innermost(el: HTMLElement): Node[] {
  const out: Node[] = [];
  const left = [...el.childNodes].reverse();
  for (let node = left.pop(); node; node = left.pop()) {
    if (node instanceof HTMLElement && elementsOf(node).length) {
      const space = () => new TextNode(" ", el);
      left.push(space());
      for (let i = node.childNodes.length - 1; i >= 0; i--) left.push(node.childNodes[i]!);
      left.push(space());
    } else {
      node.parentNode = el;
      out.push(node);
    }
  }
  return out;
}
