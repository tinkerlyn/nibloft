import * as Y from "yjs";
import { fromBase64 } from "../src/wire";
import data from "./fixtures/web-updates.json";

export const fixtures = ["supported", "unknownBlock", "unknownInline", "unknownMark", "unknownAttribute", "webFamilies", "interop"] as const;
export type Fixture = (typeof fixtures)[number];

export const bytes = (name: Fixture | "webInsert" | "webDelete") => fromBase64(data[name])!;
export const webPassage = data.anchor;

export function load(name: Fixture) {
  const doc = new Y.Doc();
  doc.getXmlFragment("default");
  Y.applyUpdate(doc, bytes(name));
  return doc;
}

export const body = (doc: Y.Doc) => doc.getXmlFragment("default");
export const element = (parent: Y.XmlFragment, index: number) => parent.get(index) as Y.XmlElement;
export const textType = (parent: Y.XmlFragment, index = 0) => parent.get(index) as Y.XmlText;

/** Canonical update encoding for the subtree alone, independent of neighboring item clocks. */
export function encodeSubtree(type: Y.XmlElement | Y.XmlText) {
  const standalone = new Y.Doc();
  standalone.clientID = 900;
  body(standalone).push([type.clone()]);
  const encoded = Y.encodeStateAsUpdate(standalone);
  standalone.destroy();
  return encoded;
}
