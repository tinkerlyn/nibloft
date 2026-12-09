import {
  applyUpdate,
  createAbsolutePositionFromRelativePosition,
  createRelativePositionFromTypeIndex,
  decodeRelativePosition,
  Doc,
  encodeRelativePosition,
  encodeStateAsUpdate,
  encodeStateVector,
} from "yjs";
import { defineCorpus, toHex } from "./suite";

export const yjsCorpus = defineCorpus("Yjs", (test) => {
  test("fixed IDs produce identical updates, state vectors and relative positions", () => {
    const source = new Doc();
    const replica = new Doc();
    source.clientID = 17;
    replica.clientID = 42;
    try {
      const text = source.getText("document");
      text.insert(0, "A雪🖋Z");
      const anchor = encodeRelativePosition(createRelativePositionFromTypeIndex(text, 4));
      const initial = encodeStateAsUpdate(source);
      applyUpdate(replica, initial);
      replica.getText("document").insert(1, "!");
      replica.getText("document").delete(0, 1);
      const delta = encodeStateAsUpdate(replica, encodeStateVector(source));
      applyUpdate(source, delta);
      const index = createAbsolutePositionFromRelativePosition(decodeRelativePosition(anchor), source)?.index ?? null;
      if (text.toString() !== "!雪🖋Z" || index !== 4) throw new Error(`Unexpected merged text or relative position: ${text.toString()}, ${index}`);
      return {
        initial: toHex(initial),
        delta: toHex(delta),
        update: toHex(encodeStateAsUpdate(source)),
        vector: toHex(encodeStateVector(source)),
        anchor: toHex(anchor),
        index,
      };
    } finally {
      source.destroy();
      replica.destroy();
    }
  });

  test(
    "getRandomValues and client IDs work even when Math.random throws",
    () => {
      const restore = Math.random;
      Math.random = () => {
        throw new Error("Attempted insecure entropy");
      };
      try {
        const bytes = new Uint8Array(32);
        const first = new Doc();
        const second = new Doc();
        try {
          return {
            fillsSameBuffer: globalThis.crypto.getRandomValues(bytes) === bytes && bytes.some((byte) => byte !== 0),
            distinctClients: first.clientID !== second.clientID,
            uint32: [first.clientID, second.clientID].every((id) => id >>> 0 === id),
          };
        } finally {
          first.destroy();
          second.destroy();
        }
      } finally {
        Math.random = restore;
      }
    },
    { fillsSameBuffer: true, distinctClients: true, uint32: true },
  );
});
