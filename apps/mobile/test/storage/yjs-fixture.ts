import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";

export function documentEdit(text: string): Uint8Array {
  const doc = new Doc();
  try {
    doc.getMap("test").set(text, true);
    return encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

export function documentKeys(snapshot: Uint8Array): string[] {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    return [...doc.getMap("test").keys()].sort();
  } finally {
    doc.destroy();
  }
}
