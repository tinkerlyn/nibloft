import { vi } from "vitest";

const matches = (node: TinyNode, selector: string) => {
  const names = /^(\[[\w-]+\])+$/.test(selector) && selector.slice(1, -1).split("][");
  return !!names && names.every((name) => name in node.attributes);
};

/**
 * As much of a DOM as react-dom needs to draw and draw again, for tests of what stays mounted: the web tests run without a
 * browser. It has no layout and no events, and finds elements by their attributes alone (`[data-a][hidden]`). Call `tinyDom()` in
 * `vi.hoisted` or before react-dom is imported.
 */
export class TinyNode {
  childNodes: TinyNode[] = [];
  parentNode: TinyNode | null = null;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty() {} };
  namespaceURI = "http://www.w3.org/1999/xhtml";
  /** How many times it was put somewhere or taken away. */
  moves = 0;
  constructor(
    public nodeName: string,
    public nodeType: number,
    public ownerDocument: unknown,
    public nodeValue = "",
  ) {}
  get tagName() {
    return this.nodeName;
  }
  /** Of a select: none, so that react-dom has nothing to mark as chosen. */
  get options(): TinyNode[] {
    return [];
  }
  get firstChild(): TinyNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TinyNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): TinyNode | null {
    return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
  }
  get parentElement(): TinyNode | null {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (text) this.appendChild(new TinyNode("#text", 3, this.ownerDocument, text));
  }
  insertBefore(node: TinyNode, before: TinyNode | null) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    node.moves++;
    return node;
  }
  appendChild(node: TinyNode) {
    return this.insertBefore(node, null);
  }
  removeChild(node: TinyNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    node.moves++;
    return node;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  addEventListener() {}
  dispatchEvent() {}
  /** React calls it for `autoFocus`. */
  focus() {}
  querySelector(selector: string): TinyNode | null {
    return this.all().find((node) => node !== this && matches(node, selector)) ?? null;
  }
  closest(selector: string): TinyNode | null {
    return matches(this, selector) ? this : (this.parentNode?.closest(selector) ?? null);
  }
  contains(node: unknown) {
    return this.all().includes(node as TinyNode);
  }
  removeEventListener() {}
  /** Every element in it, itself first, in the order of the page. */
  all(): TinyNode[] {
    return [this, ...this.childNodes.flatMap((child) => child.all())];
  }
  having(attribute: string) {
    return this.all().filter((node) => attribute in node.attributes);
  }
}

export function tinyDom() {
  const document = new TinyNode("#document", 9, null) as TinyNode & Record<string, unknown>;
  const make = (tag: string) => new TinyNode(tag.toUpperCase(), 1, document);
  Object.assign(document, {
    createElement: make,
    createElementNS: (_: string, tag: string) => make(tag),
    createTextNode: (text: string) => new TinyNode("#text", 3, document, text),
    documentElement: make("html"),
    activeElement: null,
    visibilityState: "visible",
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  });
  document.defaultView = window;
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("getSelection", () => null);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  return document;
}
