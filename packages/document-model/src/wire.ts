import { Mark, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { createEncoder, toUint8Array, writeAny } from "lib0/encoding";
import { digest } from "lib0/hash/sha256";
import * as Y from "yjs";
import { documentSchema, validAttribute, type Attribute } from "./schema";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const packed = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    result += alphabet[packed >> 18] + alphabet[(packed >> 12) & 63];
    result += i + 1 < bytes.length ? alphabet[(packed >> 6) & 63] : "=";
    result += i + 2 < bytes.length ? alphabet[packed & 63] : "=";
  }
  return result;
}

export function fromBase64(value: string): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4) return null;
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i += 4) {
    const a = alphabet.indexOf(value[i]);
    const b = alphabet.indexOf(value[i + 1]);
    const c = alphabet.indexOf(value[i + 2]);
    const d = alphabet.indexOf(value[i + 3]);
    bytes.push((a << 2) | (b >> 4));
    if (c >= 0) bytes.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) bytes.push(((c & 3) << 6) | d);
  }
  return Uint8Array.from(bytes);
}

export function decodePosition(value: string): Y.RelativePosition | null {
  if (typeof value !== "string" || value.length > 512) return null;
  const bytes = fromBase64(value);
  if (!bytes) return null;
  try {
    return Y.decodeRelativePosition(bytes);
  } catch {
    return null;
  }
}

export const encodePosition = (position: Y.RelativePosition) => toBase64(Y.encodeRelativePosition(position));

export function markKey(mark: Mark): string {
  if (mark.type.excludes(mark.type)) return mark.type.name;
  // y-tiptap 3.3.1 hashes lib0's binary encoding of the mark JSON and folds SHA-256 to six bytes.
  const encoder = createEncoder();
  writeAny(encoder, mark.toJSON());
  const hash = digest(toUint8Array(encoder));
  for (let i = 6; i < hash.length; i++) hash[i % 6] ^= hash[i];
  return `${mark.type.name}--${toBase64(hash.subarray(0, 6))}`;
}

/**
 * How the document stores a mark that was read from it, by the mark. A stored mark can lack attributes the schema has a
 * default for: the server's converters, templates and API clients have written links with four, two or one of the six.
 * `Mark.attrs` has the defaults filled in, and written back like that it is another format to Yjs. Text typed inside such
 * a link would then get a link of its own, and Yjs would open the stored one again after it.
 */
const storedAttrs = new WeakMap<Mark, Record<string, unknown>>();

export function readMark(key: string, value: unknown): Mark | null {
  const name = key.replace(/--[A-Za-z0-9+/]{8}$/, "");
  if (!Object.hasOwn(documentSchema.marks, name) || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const type = documentSchema.marks[name];
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return null;
  for (const [attr, input] of Object.entries(value)) {
    if (!Object.hasOwn(type.spec.attrs ?? {}, attr) || !validAttribute(attr, input, name)) return null;
  }
  const mark = type.create(value as Record<string, unknown>);
  // Accept older server-generated plain keys too. They remain unchanged until this mark is explicitly edited.
  if (key !== name && key !== markKey(mark)) return null;
  storedAttrs.set(mark, value as Record<string, unknown>);
  return mark;
}

/** Marks as Yjs text attributes, each with every attribute: for new text, copies included. */
export const markAttrs = (marks: readonly Mark[]) => Object.fromEntries(marks.map((mark) => [markKey(mark), mark.attrs]));

/** The same for text that shares a stored run's format: a mark read from the document as it is stored there. */
export const storedMarkAttrs = (marks: readonly Mark[]) => Object.fromEntries(marks.map((mark) => [markKey(mark), storedAttrs.get(mark) ?? mark.attrs]));

/** Only used on a verified clean element whose type is unchanged. */
export function writeAttributes(y: Y.XmlElement, node: ProseMirrorNode) {
  const element = y as Y.XmlElement<Record<string, Attribute>>;
  for (const [key, value] of Object.entries(node.attrs)) {
    const previous = element.getAttribute(key);
    if (value === null && previous !== undefined) element.removeAttribute(key);
    else if (value !== null && value !== previous) element.setAttribute(key, value);
  }
}

/** Serialize only newly constructed or verified clean content, never a native projection. */
export function newElement(node: ProseMirrorNode): Y.XmlElement {
  const result = new Y.XmlElement(node.type.name);
  for (const [key, value] of Object.entries(node.attrs)) if (value !== null) result.setAttribute(key, value);
  const children = newChildren(node);
  if (children.length) result.insert(0, children);
  return result;
}

/** `format`: how the marks of its text are written. */
export function newChildren(node: Pick<ProseMirrorNode, "forEach">, format = markAttrs): (Y.XmlElement | Y.XmlText)[] {
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  let text: Y.XmlText | undefined;
  let offset = 0;
  node.forEach((child) => {
    if (child.isText) {
      if (!text) {
        text = new Y.XmlText();
        children.push(text);
        offset = 0;
      }
      text.insert(offset, child.text!, format(child.marks));
      offset += child.text!.length;
    } else {
      text = undefined;
      children.push(newElement(child));
    }
  });
  return children;
}
