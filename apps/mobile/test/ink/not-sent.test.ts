// Changes not sent for Notebook and Whiteboard work: the reason line, what Discard deletes, and one entry per page for
// work set aside as a whole.
import { describe, expect, it, vi } from "vitest";
import { Alert } from "react-native";
import { ConnectionError } from "../../src/connection/errors";
import { setLocaleResolver, t as translate } from "../../src/reuse/i18n";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Text: () => null, View: () => null }));
vi.mock("../../src/storage/expo", () => ({ replicaStorage: {} }));

const { InkRefusals, discardMessage, refusedLabel, refusedMessage } = await import("../../src/ink/InkNotSent");
const { groupRefusedInk } = await import("../../src/ink/sync/refused");
const { mergeRefusedInk } = await import("../../src/ink/objects/refusals");

setLocaleResolver(() => "en");
const t = translate as Parameters<typeof refusedMessage>[1];
const entry = (fields: Partial<Parameters<typeof refusedMessage>[0]>) => ({
  sequence: 1,
  pageId: "p",
  error: null,
  detached: false,
  ops: ["create"],
  moves: false,
  paper: null,
  ...fields,
});

describe("Changes not sent for ink", () => {
  it("says a notebook keeps one sheet when the server refuses deleting the last one", () => {
    expect(refusedMessage(entry({ ops: ["deleteScope"], error: "invalid_input" }), t)).toBe(t("notebook.lastSheet"));
    expect(refusedMessage(entry({ ops: ["create"], error: "invalid_input" }), t)).toBe(t("surfaceSync.invalid"));
  });

  it("says what Discard deletes: handwriting, the named sheet change, or a page's set-aside work", () => {
    expect(discardMessage(entry({}), "Lecture", t)).toBe(t("mobileNotebook.discardHandwriting"));
    const paper = entry({ ops: ["updateScope"], paper: "grid" });
    expect(discardMessage(paper, "Lecture", t)).toBe(t("mobileNotebook.discardSheet", { change: refusedLabel(paper, t) }));
    expect(discardMessage(paper, "Lecture", t)).toContain("Grid");
    expect(discardMessage({ pageId: "p", count: 240 }, "Lecture", t)).toBe(
      "240 changes to “Lecture”, with any handwriting in them, are deleted from this iPad. They can’t be brought back.",
    );
  });

  it("lists refused operations one by one and set-aside work once per page", () => {
    const refused = [
      entry({ sequence: 1, error: "scope_deleted" }),
      entry({ sequence: 2, pageId: "a", detached: true }),
      entry({ sequence: 3, pageId: "b", detached: true }),
      entry({ sequence: 4, pageId: "a", detached: true }),
      entry({ sequence: 5, error: "rev_mismatch", ops: ["updateScope"] }),
    ];
    expect(groupRefusedInk(refused)).toEqual([refused[0], { pageId: "a", count: 2 }, { pageId: "b", count: 1 }, refused[4]]);
  });

  it("labels Discard for one change and Discard changes for a page's set-aside work", () => {
    const labels: string[] = [];
    InkRefusals({
      entries: mergeRefusedInk([entry({ sequence: 1, error: "scope_deleted" }), entry({ sequence: 2, detached: true }), entry({ sequence: 3, detached: true })], []),
      pages: new Map(),
      t,
      button: (label) => {
        labels.push(label);
        return null;
      },
      style: undefined,
      titleStyle: undefined,
      textStyle: undefined,
      onDiscard: async () => undefined,
      onCopy: async () => true,
      failed: () => undefined,
    });
    expect(labels).toEqual([t("mobileSidebar.discard"), t("mobileNotebook.discardChanges")]);
    expect(labels[1]).toBe("Discard changes");
  });

  it("names the storage limit, and offers Retry only on work it refused", async () => {
    const full = entry({ sequence: 1, error: "storage_limit:pool_limit" });
    expect(refusedMessage(full, t)).toBe(t("policy.storage.poolLimit"));
    expect(refusedMessage(entry({ error: "storage_limit" }), t)).toBe(t("policy.storageLimit"));
    const pressed: [string, () => void][] = [];
    const retry = vi.fn(async () => {});
    vi.mocked(Alert.alert).mockClear();
    InkRefusals({
      entries: [{ ...full, retry }, entry({ sequence: 2, error: "dependency_failed" })],
      pages: new Map(),
      t,
      button: (label, press) => {
        pressed.push([label, press]);
        return null;
      },
      style: undefined,
      titleStyle: undefined,
      textStyle: undefined,
      onDiscard: async () => undefined,
      onCopy: async () => true,
      failed: () => undefined,
    });
    expect(pressed.map(([label]) => label)).toEqual([t("surfaceSync.retry"), t("mobileSidebar.discard"), t("mobileSidebar.discard")]);
    pressed[0]![1]();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    expect(Alert.alert).not.toHaveBeenCalled();
    retry.mockRejectedValueOnce(new ConnectionError("offline"));
    pressed[0]![1]();
    await vi.waitFor(() => expect(Alert.alert).toHaveBeenCalledExactlyOnceWith(t("offline.unavailable")));
  });

  const text = (fields: Partial<Parameters<typeof mergeRefusedInk>[1][number]>) => ({
    pageId: "p",
    itemId: "t1",
    action: "edit" as const,
    text: "Mine",
    payload: { x: 0, y: 0, text: "Mine", size: 24, color: "default" },
    reason: "rev_mismatch",
    sequences: [2],
    detached: false,
    ...fields,
  });

  it("lists a refused text once, with its follow-ups, among the other refused work and in order", () => {
    const refused = [
      entry({ sequence: 1, error: "scope_deleted" }),
      entry({ sequence: 2, error: "rev_mismatch", ops: ["update"] }),
      entry({ sequence: 3, error: "dependency_failed", ops: ["update"] }),
      entry({ sequence: 4, error: "rev_mismatch", ops: ["updateScope"] }),
      entry({ sequence: 5, error: "rebase_conflict", ops: ["delete"] }),
    ];
    const edit = text({ sequences: [2, 3] });
    const deleted = text({ itemId: "t2", action: "delete", payload: undefined, text: "Theirs", reason: "rebase_conflict", sequences: [5] });
    const merged = mergeRefusedInk(refused, [deleted, edit]);
    expect(merged).toEqual([refused[0], { ...edit, kind: "text" }, refused[3], { ...deleted, kind: "text" }]);
    // AppShell counts these entries: the text and its follow-up are one.
    expect(merged).toHaveLength(4);
  });

  it("offers Add as a copy only on a text with what was typed, and quotes it", () => {
    const labels: string[] = [];
    const lines: unknown[] = [];
    const tree = InkRefusals({
      entries: mergeRefusedInk(
        [entry({ sequence: 2, ops: ["update"] }), entry({ sequence: 5, ops: ["delete"] })],
        [text({}), text({ itemId: "t2", action: "delete", payload: undefined, text: "Theirs", sequences: [5] })],
      ),
      pages: new Map(),
      t,
      button: (label) => {
        labels.push(label);
        return null;
      },
      style: undefined,
      titleStyle: undefined,
      textStyle: undefined,
      onDiscard: async () => undefined,
      onCopy: async () => true,
      failed: () => undefined,
    });
    for (const node of tree as { props: { children: unknown[] } }[]) lines.push(...node.props.children);
    expect(labels).toEqual([t("ink.textAddCopy"), t("mobileSidebar.discard"), t("mobileSidebar.discard")]);
    expect(JSON.stringify(lines)).toContain("“Mine”");
    expect(JSON.stringify(lines)).toContain("“Theirs”");
  });

  it("says that a text wasn't sent for lack of storage", () => {
    const [refused] = mergeRefusedInk([entry({ sequence: 2, ops: ["update"] })], [text({ reason: "storage_limit:member_allocation" })]);
    const lines: unknown[] = [];
    const tree = InkRefusals({
      entries: [{ ...refused!, retry: async () => {} }],
      pages: new Map(),
      t,
      button: (label) => {
        lines.push(label);
        return null;
      },
      style: undefined,
      titleStyle: undefined,
      textStyle: undefined,
      onDiscard: async () => undefined,
      onCopy: async () => true,
      failed: () => undefined,
    });
    expect(lines).toContain(t("surfaceSync.retry"));
    expect(JSON.stringify(tree)).toContain(t("policy.storage.memberAllocation"));
  });

  it("keeps work set aside with its page as one entry, counting its texts, and quotes the typed texts in it", () => {
    const refused = [entry({ sequence: 1, detached: true }), entry({ sequence: 2, detached: true, ops: ["update"] }), entry({ sequence: 3, detached: true })];
    const merged = mergeRefusedInk(refused, [text({ sequences: [2], detached: true, reason: "set_aside" })]);
    expect(merged).toEqual([{ pageId: "p", count: 3, texts: ["Mine"] }]);
    const tree = InkRefusals({
      entries: merged,
      pages: new Map(),
      t,
      button: () => null,
      style: undefined,
      titleStyle: undefined,
      textStyle: undefined,
      onDiscard: async () => undefined,
      onCopy: async () => true,
      failed: () => undefined,
    });
    expect(JSON.stringify(tree)).toContain("“Mine”");
  });
});
