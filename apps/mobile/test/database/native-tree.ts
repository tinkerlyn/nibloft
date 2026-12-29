import { createRequire } from "node:module";
import { act, createElement, type ReactNode } from "react";
import { vi } from "vitest";

/**
 * What React draws, as a tree in its order, for tests of screens: `native("Text")` stands for a component of React Native, and
 * each element holds its last props. An element that stays the same object was not mounted anew.
 *
 * The test mocks "react" with the web's, as the other tests of screens do.
 */
export class Element {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  childNodes: (Element | TextNode)[] = [];
  parentNode: Element | null = null;
  props: Record<string, any> = {};
  style = {};
  constructor(
    readonly nodeName: string,
    readonly ownerDocument: object,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get kind(): string {
    return this.props.kind;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  set textContent(text: string) {
    this.childNodes = text ? [new TextNode(text)] : [];
  }
  removeChild(child: Element | TextNode) {
    this.childNodes = this.childNodes.filter((node) => node !== child);
    child.parentNode = null;
  }
  appendChild(child: Element | TextNode) {
    this.insertBefore(child, null);
  }
  insertBefore(child: Element | TextNode, before: Element | TextNode | null) {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes = this.childNodes.toSpliced(at, 0, child);
    child.parentNode = this;
  }
  all(): Element[] {
    return this.childNodes.flatMap((node) => (node instanceof Element ? [node, ...node.all()] : []));
  }
  get text(): string {
    return this.childNodes.map((node) => (node instanceof Element ? node.text : node.nodeValue)).join("");
  }
  /** Its props and children without functions, to compare two trees. */
  plain(): unknown {
    const { kind, children: _children, ...props } = this.props;
    return {
      kind,
      props: JSON.parse(JSON.stringify(props, (_key, value) => (typeof value === "function" ? "function" : value))),
      children: this.childNodes.map((n) => (n instanceof Element ? n.plain() : n.nodeValue)),
    };
  }
}
class TextNode {
  nodeType = 3;
  parentNode: Element | null = null;
  constructor(public nodeValue: string) {}
}

export const native = (kind: string) =>
  function Native(props: Record<string, unknown>) {
    const children = props.children as ReactNode;
    return createElement(
      "x-native",
      { ref: (element: Element | null) => void (element && (element.props = { ...props, kind })) },
      typeof children === "function" ? null : children,
    );
  };

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as { createRoot(container: unknown): { render(node: ReactNode): void; unmount(): void } };

export function nativeRoot() {
  const document: Record<string, unknown> = { nodeType: 9, addEventListener() {} };
  document.createElement = (name: string) => new Element(name, document);
  document.createTextNode = (text: string) => new TextNode(text);
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = new Element("DIV", document);
  const root = createRoot(container);
  return {
    container,
    render: (node: ReactNode) => act(async () => root.render(node)),
    unmount: () => act(async () => root.unmount()),
  };
}
