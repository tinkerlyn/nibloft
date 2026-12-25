import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { caretOf } from "../../../src/document/live/caret";
import { Peers, personColor, PRESENCE_TIMEOUT } from "../../../src/document/live/presence";
import { authFrame, awarenessFrame, awarenessId, keepAliveFrame, readFrame, syncFrame, type AwarenessEntry } from "../../../src/document/live/protocol";

/** The frames, the list of people and the caret of a live room. `live.real-server.test.mjs` runs them against the server. */

const bytes = (...parts: (number | string | Uint8Array)[]) =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === "number" ? [part] : [...(typeof part === "string" ? new TextEncoder().encode(part) : part)])));

describe("frames", () => {
  it("writes each frame as the room reads it", () => {
    expect(authFrame("p", "token")).toEqual(bytes(1, "p", 2, 0, 5, "token"));
    expect(syncFrame("p", Uint8Array.of(0))).toEqual(bytes(1, "p", 0, 0, 1, 0));
    expect(keepAliveFrame("p")).toEqual(bytes(1, "p", 3));
    // A device's client ID is over 32 bits: 2^32 is five bytes of seven bits.
    expect(awarenessFrame("p", 2 ** 32, 300, "{}")).toEqual(bytes(1, "p", 1, 11, 1, 128, 128, 128, 128, 16, 172, 2, 2, "{}"));
    expect(awarenessId(Uint8Array.of(255, 255, 255, 255, 255, 255, 7))).toBe(2 ** 48 - 1 + 2 ** 32);
  });

  it("reads what the room sends", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "héllo");
    const update = Y.encodeStateAsUpdate(doc);
    const vector = Y.encodeStateVector(doc);
    expect(readFrame("p", bytes(1, "p", 2, 2, 8, "readonly"))).toEqual({ type: "authenticated" });
    expect(readFrame("p", bytes(1, "p", 2, 1, 9, "bad_token"))).toEqual({ type: "denied", reason: "bad_token" });
    expect(readFrame("p", bytes(1, "p", 0, 0, vector.length, vector))).toEqual({ type: "vector", clocks: new Map([[doc.clientID, 5]]) });
    expect(readFrame("p", bytes(1, "p", 4, 1, update.length, update))).toEqual({ type: "update", update, reply: true });
    expect(readFrame("p", bytes(1, "p", 0, 2, update.length, update))).toEqual({ type: "update", update, reply: false });
    const state = { user: { name: "Zoë 🙂", color: "#2563eb" }, cursor: null };
    expect(readFrame("p", awarenessFrame("p", 2 ** 48, 7, JSON.stringify(state)))).toEqual({
      type: "awareness",
      entries: [{ clientId: 2 ** 48, clock: 7, state }],
    });
  });

  it("ignores another room and unknown types, and throws at a frame cut short", () => {
    expect(readFrame("q", keepAliveFrame("p"))).toBeUndefined();
    expect(readFrame("p", bytes(1, "p", 9))).toBeUndefined();
    const whole = awarenessFrame("p", 2 ** 40, 1, '{"user":{"name":"A"}}');
    for (let length = 0; length < whole.length; length++) expect(() => readFrame("p", whole.subarray(0, length)), String(length)).toThrow();
    // A length or a number without an end.
    expect(() => readFrame("p", bytes(1, "p", 1, 255, 255, 255, 255, 255, 255, 255, 255, 255))).toThrow();
  });
});

describe("people", () => {
  const entry = (clientId: number, clock: number, name: string | null): AwarenessEntry => ({ clientId, clock, state: name && { user: { name, color: "#16a34a" } } });
  const names = (peers: Peers) => peers.list.map(({ name }) => name);

  it("lists the others in the order they came, once per open copy, and drops who leaves or falls silent", () => {
    const peers = new Peers();
    const own = new Set([9]);
    expect(peers.apply([entry(1, 1, "Ada"), entry(9, 1, "Me"), entry(2, 1, "Ben")], own, 0)).toBe(true);
    expect(names(peers)).toEqual(["Ada", "Ben"]);
    const { list } = peers;
    // Renewed presence, a caret that moved and an older message change nothing on screen.
    expect(peers.apply([entry(1, 2, "Ada"), entry(2, 0, "Old")], own, 10_000)).toBe(false);
    expect(peers.list).toBe(list);
    // Someone who leaves says so under the clock they had, or a later one.
    expect(peers.apply([entry(2, 1, null)], own, 11_000)).toBe(true);
    expect(names(peers)).toEqual(["Ada"]);
    expect(peers.expire(10_000 + PRESENCE_TIMEOUT - 1)).toBe(false);
    expect(peers.expire(10_000 + PRESENCE_TIMEOUT)).toBe(true);
    expect(names(peers)).toEqual([]);
  });

  it("keeps the names over a reconnect until the new connection has named them", () => {
    const peers = new Peers();
    peers.apply([entry(1, 5, "Ada"), entry(2, 5, "Ben")], new Set(), 0);
    peers.age();
    expect(names(peers)).toEqual(["Ada", "Ben"]);
    // The room names those still there under the clock they had.
    expect(peers.apply([entry(2, 5, "Ben")], new Set(), 1_000)).toBe(false);
    expect(peers.dropOld()).toBe(true);
    expect(names(peers)).toEqual(["Ben"]);
    expect(peers.clear()).toBe(true);
    expect(peers.clear()).toBe(false);
  });

  it("takes no more than a name and a plain colour from what another client says", () => {
    const peers = new Peers();
    const states = [null, 5, {}, { user: "x" }, { user: { name: 3 } }, { user: { name: "  " } }, { user: { name: "B".repeat(5_000), color: "url(javascript:0)" } }];
    peers.apply(states.map((state, clientId) => ({ clientId, clock: 1, state })), new Set(), 0);
    expect(peers.list).toEqual([
      { clientId: 5, name: "?", color: "#e11d48" },
      { clientId: 6, name: "B".repeat(200), color: "#e11d48" },
    ]);
    peers.apply(Array.from({ length: 400 }, (_, index) => entry(100 + index, 1, "Many")), new Set(), 0);
    expect(peers.list).toHaveLength(50);
  });

  it("gives a person the colour the web app gives them", () => {
    // `colorFor` in apps/web/src/editor/PageEditor.tsx.
    expect([personColor(""), personColor("a"), personColor("user-1")]).toEqual(["#e11d48", "#ea580c", expect.stringMatching(/^#[\da-f]{6}$/)]);
  });
});

describe("caret", () => {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment("default");
  const mention = new Y.XmlElement("mention");
  const paragraph = new Y.XmlElement("paragraph");
  const empty = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText("one"), mention, new Y.XmlText("two")]);
  fragment.insert(0, [paragraph, empty]);
  const ref = (index: number) => Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(fragment.get(index) as Y.XmlElement, 0, -1))).toString("base64");
  const refs = fragment.toArray().map((_, index) => ref(index));
  const at = (block: string, offset: number) => ({ from: { block, offset }, to: { block, offset } });
  /** Where a browser draws the caret: the character offset in the block, a mention being one. */
  const drawn = (offset: number, block = refs[0]!) => {
    const caret = caretOf(doc, at(block, offset));
    if (!caret) return;
    const position = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(caret.head as object), doc)!;
    const children = paragraph.toArray();
    if (position.type === (empty as never)) return "empty";
    const index = children.indexOf(position.type as never);
    if (index < 0) return children.slice(0, position.index).reduce((sum, child) => sum + (child instanceof Y.XmlText ? child.length : 1), 0);
    return children.slice(0, index).reduce((sum, child) => sum + (child instanceof Y.XmlText ? child.length : 1), 0) + position.index;
  };

  it("stands where the native selection does, on both sides of a mention and in an empty block", () => {
    expect([0, 1, 2, 3, 4, 5, 7].map((offset) => drawn(offset))).toEqual([0, 1, 2, 3, 4, 5, 7]);
    expect(drawn(0, refs[1])).toBe("empty");
    expect(drawn(8)).toBeUndefined();
    expect(drawn(-1)).toBeUndefined();
    expect(drawn(1, refs[1])).toBeUndefined();
    expect(caretOf(doc, at("AAAA", 0))).toBeUndefined();
  });

  it("waits for the server to have the text it stands on", () => {
    const clocks = Y.decodeStateVector(Y.encodeStateVector(doc));
    expect(caretOf(doc, at(refs[0]!, 3), clocks)).toBeDefined();
    (paragraph.get(0) as Y.XmlText).insert(3, "!");
    expect(caretOf(doc, at(refs[0]!, 4), clocks)).toBeUndefined();
    expect(caretOf(doc, at(refs[0]!, 2), clocks)).toBeDefined();
    expect(caretOf(doc, at(refs[0]!, 4), Y.decodeStateVector(Y.encodeStateVector(doc)))).toBeDefined();
  });
});
