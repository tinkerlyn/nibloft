import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { author } from "../edit/access-fixture";
import { keystrokes, newPage } from "./fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a replica of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

describe("the rows of someone typing", () => {
  it("are one until a request takes it, with all that was typed, and go to the server in one request", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    const note = "Meet Anna on Tuesday\nBring the contract";
    await p.type(keystrokes(note));
    expect(await p.rows()).toHaveLength(1);
    expect(await p.typed()).toEqual([note]);
    expect(await p.text()).toBe(note);
    await p.confirm();
    await p.d.flush();
    expect(p.d.requests).toHaveLength(1);
    expect(p.d.requests[0]!.ids).toHaveLength(1);
    expect(p.d.server.text(p.id)).toBe("<paragraph>Meet Anna on Tuesday</paragraph><paragraph>Bring the contract</paragraph>");
  });

  it("keeps a row the server may have as it left, and what is typed meanwhile in the next one", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    await p.confirm();
    const base = await p.type(keystrokes("First"));
    const [sent] = await p.rows();
    p.d.loseReplies(1);
    await p.d.flush();
    // The reply was lost: the row is still unsent for all this iPad knows, and the server has it.
    expect(p.d.requests.map(({ ids }) => ids)).toEqual([[sent!.operation_id]]);
    await p.type(keystrokes(" and second", "First"), base);
    const rows = await p.rows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(sent);
    await p.d.flush();
    expect(p.d.server.text(p.id)).toBe("<paragraph>First and second</paragraph>");
    expect((await p.rows()).every(({ acknowledged }) => acknowledged)).toBe(true);
  });

  it("loses and doubles nothing while requests leave between and during the saves", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    await p.confirm();
    const note = "The quick brown fox jumps over the lazy dog, and then does it all once more.";
    let base = (await p.d.drafts.read(p.id))!.base;
    const sends: Promise<void>[] = [];
    for (const [index, text] of keystrokes(note).entries()) {
      const save = p.d.drafts.save(p.id, text, base);
      if (index % 7 === 0) sends.push(p.d.flush(3_000));
      base = await save;
    }
    await Promise.all(sends);
    await p.d.flush();
    expect(p.d.server.text(p.id)).toBe(`<paragraph>${note}</paragraph>`);
    expect(await p.text()).toBe(note);
    const ids = p.d.requests.flatMap((request) => request.ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("stay apart in two panes, each on the text it shows, and hold both", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    p.d.drafts.retain(p.id);
    await p.confirm();
    const start = await p.type(["Shared line"]);
    await Promise.all([p.type(keystrokes(" one", "Shared line"), start), p.type(keystrokes("two ").map((text) => `${text}Shared line`), start)]);
    expect(await p.text()).toBe("two Shared line one");
    await p.d.flush();
    expect(p.d.server.text(p.id)).toBe("<paragraph>two Shared line one</paragraph>");
  });

  it("starts a new row for a change that deletes sent text or moves someone's line, so that nothing typed over it goes unsaid", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    await p.confirm();
    await p.type(["alpha omega"]);
    await p.d.flush();
    // Their line cut by Enter: its end moves, which is more than was typed.
    const base = await p.type(["alpha \nomega"]);
    await p.type(["alpha \nomega!", "alpha \nomega!!"], base);
    expect((await p.rows()).filter(({ acknowledged }) => !acknowledged)).toHaveLength(2);
    expect(await p.typed()).toEqual(["\n", "!!"]);
    await p.d.flush();
    expect(p.d.server.text(p.id)).toBe("<paragraph>alpha </paragraph><paragraph>omega!!</paragraph>");
  });

  it("starts a new row at 8 KiB, and one after a relaunch", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    const long = "0123456789".repeat(700);
    const base = await p.type([long, long + long]);
    expect(await p.rows()).toHaveLength(2);
    p.d.drafts["openRows"].clear(); // A relaunch knows of no row that is certain not to have left.
    await p.type([`${long}${long}!`], base);
    expect(await p.rows()).toHaveLength(3);
    expect(await p.text()).toBe(`${long}${long}!`);
  });

  it("leaves with an end of access only what was typed, as a row for each keystroke did", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    await p.confirm();
    await p.type(keystrokes("Call Anna"));
    await p.d.publish([]);
    expect(await p.d.recovered(p.id)).toBe("Call Anna");
  });
});

describe("text typed before the server knows the page", () => {
  it("leaves as soon as the server confirms the page, without waiting for the next sync", async () => {
    const p = await newPage();
    p.d.drafts.retain(p.id);
    const sent: string[] = [];
    const stop = p.d.drafts.sender.attach({
      online: () => true,
      wire: { send: async (pageId, generation, updates, beforeSend) => {
        const guard = await beforeSend();
        const start = async () => {
          p.d.server.handle(pageId, generation, updates, false);
          sent.push(pageId);
        };
        await (guard ? guard(start) : start());
      } },
    });
    await p.type(keystrokes("Early words"));
    // The sender looks at the page, may not send it yet, and has nothing that would make it look again.
    await p.d.drafts.sender.flush();
    expect(sent).toEqual([]);
    await p.confirm();
    await vi.waitFor(() => expect(sent).toEqual([p.id]));
    expect(p.d.server.text(p.id)).toBe("<paragraph>Early words</paragraph>");
    await p.d.drafts.sender.settled();
    stop();
  });
});

describe("a new page going over to the native editor while it is open", () => {
  /** A page whose text the server has and this iPad downloaded, open in a pane whose field `idle` tells of. */
  async function settledPage(idle: () => boolean) {
    const p = await newPage();
    const release = p.d.drafts.retain(p.id, idle);
    await p.confirm();
    const base = await p.type(["All sent"]);
    await p.d.flush();
    await p.download();
    return { ...p, release, base };
  }

  it("waits while someone is in the field, and goes over once they left it", async () => {
    let focused = true;
    const p = await settledPage(() => !focused);
    expect(await p.d.drafts.read(p.id)).toMatchObject({ text: "All sent" });
    expect([await p.retired(), p.d.drafts.handedOver(p.id)]).toEqual([0, false]);
    focused = false;
    expect(await p.d.drafts.read(p.id)).toBeUndefined();
    expect([await p.retired(), p.d.drafts.handedOver(p.id)]).toEqual([1, true]);
  });

  it("waits for every pane, one that cannot show the editor too", async () => {
    const p = await settledPage(() => true);
    const other = p.d.drafts.retain(p.id);
    expect(await p.d.drafts.read(p.id)).toMatchObject({ text: "All sent" });
    await other();
    expect(await p.d.drafts.read(p.id)).toBeUndefined();
    expect(await p.retired()).toBe(1);
  });

  it("waits for text that is not sent, and for the body that holds it", async () => {
    const p = await settledPage(() => true);
    const base = await p.type(["All sent, not this"], p.base);
    expect(await p.d.drafts.read(p.id)).toMatchObject({ text: "All sent, not this" });
    await p.d.flush();
    expect(await p.d.drafts.read(p.id)).toMatchObject({ text: "All sent, not this" });
    expect(base).toBeDefined();
    await p.download();
    expect(await p.d.drafts.read(p.id)).toBeUndefined();
  });

  it("takes the draft back for a keystroke that comes as it goes over, unlocked and in its place", async () => {
    const p = await settledPage(() => true);
    expect(await p.d.drafts.read(p.id)).toBeUndefined();
    await p.type(["All sent!"], p.base);
    expect(p.d.drafts.handedOver(p.id)).toBe(false);
    expect(await p.d.drafts.read(p.id)).toMatchObject({ text: "All sent!" });
    expect(await p.d.replica.read("SELECT * FROM document_edit_holds")).toEqual([]);
    await p.d.flush();
    expect(p.d.server.text(p.id)).toBe("<paragraph>All sent!</paragraph>");
    await p.download();
    expect(await p.d.drafts.read(p.id)).toBeUndefined();
  });

  it("does not take a draft back that was discarded, or that nobody handed over", async () => {
    const p = await settledPage(() => true);
    const base = await p.type(["All sent, not this"], p.base);
    await p.d.drafts.discard(p.id);
    await expect(p.d.drafts.save(p.id, "All sent, not this!", base)).rejects.toThrow();
    expect(await p.retired()).toBe(1);
    expect((await p.rows()).every(({ acknowledged }) => acknowledged)).toBe(true);
  });

  it("does not go over when someone enters the field as it would", async () => {
    let asked = 0;
    // Idle as the read begins and until its write commits.
    const p = await settledPage(() => ++asked < 3);
    asked = 0;
    await p.d.drafts.read(p.id).catch(() => undefined);
    expect(asked).toBeGreaterThanOrEqual(3);
    expect(await p.retired()).toBe(0);
  });
});

it("tells of other people's text as before: a line of theirs and typing below it stay theirs and the person's", async () => {
  const p = await newPage();
  p.d.drafts.retain(p.id);
  await p.confirm();
  p.d.server.web(p.id, author().append("Their line"));
  await p.download();
  await p.type(keystrokes("mine", "Their line\n"));
  expect((await p.rows()).filter(({ acknowledged }) => !acknowledged)).toHaveLength(1);
  await p.d.publish([]);
  expect(await p.d.recovered(p.id)).toBe("mine");
});
