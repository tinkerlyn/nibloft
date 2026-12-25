import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { emptyRecord } from "../../../src/document/edit/record";
import { watchUnsent, type UnsentRows, type UnsentStatus } from "../../../src/document/unsent";
import { markReset } from "../../../src/sync/catalog";
import { page } from "../../downloads/fixtures";
import { author, device } from "../edit/access-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.setConfig({ testTimeout: 20_000 });

/** The watcher on a clock of its own, with rows the test sets. Each entry of `seen` is a status and why it went. */
function watched(start?: UnsentRows | null) {
  let rows: UnsentRows | null | undefined = start;
  let offline = false;
  let time = 0;
  const due = new Set<{ run: () => void; at: number }>();
  let changed: (lost?: boolean) => void = () => undefined;
  let connection: () => void = () => undefined;
  let reads = 0;
  const seen: (UnsentStatus | "sent" | "hidden")[] = [];
  const stop = watchUnsent(
    {
      read: async () => {
        reads++;
        return rows;
      },
      subscribe: (listener) => ((changed = listener), () => (changed = () => undefined)),
      offline: () => offline,
      subscribeOffline: (listener) => ((connection = listener), () => (connection = () => undefined)),
    },
    (status, sent) => seen.push(status ?? (sent ? "sent" : "hidden")),
    () => time,
    {
      set: (run, ms) => {
        const timer = { run, at: time + ms };
        due.add(timer);
        return timer;
      },
      clear: (timer) => void due.delete(timer as { run: () => void; at: number }),
    },
  );
  const settle = async () => {
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  };
  /** Lets time pass, a timer at a time. */
  const pass = async (ms: number) => {
    await settle();
    const end = time + ms;
    for (;;) {
      const next = [...due].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      time = Math.max(time, next.at);
      due.delete(next);
      next.run();
      await settle();
    }
    time = end;
  };
  let sequence = start?.last ?? 0;
  let edit = 0;
  return {
    seen, pass, stop,
    status: () => { const last = seen.at(-1); return last === "sent" || last === "hidden" ? undefined : last; },
    reads: () => reads,
    /** Typing journaled as a new row, or into the last one. */
    type: (into = false) => {
      if (!into || !rows) sequence++;
      rows = { first: rows ? rows.first : sequence, last: sequence, lastId: `edit-${++edit}` };
      changed();
    },
    /** The server has everything up to the row before `from`, or everything. */
    acknowledge: (from?: number) => {
      rows = from !== undefined && rows ? { ...rows, first: from } : null;
      changed();
    },
    lock: () => {
      rows = undefined;
      changed(true);
    },
    unlock: (next: UnsentRows | null) => {
      rows = next;
      changed();
    },
    connect: (online: boolean) => {
      offline = !online;
      connection();
    },
  };
}

describe("what a page says of its unsent edits", () => {
  it("is nothing while each edit is sent in its time, however long someone types", async () => {
    const w = watched(null);
    // Five minutes of typing: a request leaves every 10 seconds and is answered in 2.
    for (let round = 0; round < 30; round++) {
      for (let key = 0; key < 50; key++) {
        w.type(key > 0);
        await w.pass(200);
        if (key === 9 && round) w.acknowledge(round + 1);
      }
    }
    expect(w.seen).toEqual([]);
    w.stop();
  });

  it("is that they are not sent once the last is 5 seconds old, until the server has them, and only then that none is left", async () => {
    const w = watched(null);
    w.type();
    await w.pass(4_900);
    expect(w.seen).toEqual([]);
    await w.pass(500);
    expect(w.seen).toEqual(["waiting"]);
    // More typing, a minute of it, does not hide it, and nothing but the acknowledgement clears it.
    for (let key = 0; key < 100; key++) {
      w.type(true);
      await w.pass(600);
    }
    expect(w.seen).toEqual(["waiting"]);
    w.acknowledge();
    await w.pass(300);
    expect(w.seen).toEqual(["waiting", "sent"]);
    w.stop();
  });

  it("is that they are not sent while someone types on and the oldest is 15 seconds old", async () => {
    const w = watched(null);
    for (let key = 0; key < 74; key++) {
      w.type(key % 2 === 1);
      await w.pass(200);
    }
    expect(w.seen).toEqual([]);
    for (let key = 0; key < 5; key++) {
      w.type(true);
      await w.pass(200);
    }
    expect(w.seen).toEqual(["waiting"]);
    w.stop();
  });

  it("stays while part of the edits is acknowledged", async () => {
    const w = watched(null);
    w.type();
    w.type();
    await w.pass(6_000);
    w.acknowledge(2);
    await w.pass(1_000);
    expect(w.seen).toEqual(["waiting"]);
    w.stop();
  });

  it("says offline 5 seconds after the first edit without a connection, and changes with the connection", async () => {
    const w = watched(null);
    w.connect(false);
    await w.pass(60_000);
    expect(w.seen).toEqual([]);
    for (let key = 0; key < 26; key++) {
      w.type(key > 0);
      await w.pass(200);
    }
    expect(w.seen).toEqual(["offline"]);
    w.connect(true);
    expect(w.seen).toEqual(["offline", "waiting"]);
    w.acknowledge();
    await w.pass(300);
    expect(w.seen).toEqual(["offline", "waiting", "sent"]);
    w.stop();
  });

  it("says at once of a page opened offline that has edits from before, and waits for the sender when there is a connection", async () => {
    const old = { first: 1, last: 4, lastId: "before" };
    const offline = watched(old);
    offline.connect(false);
    await offline.pass(0);
    expect(offline.seen).toEqual(["offline"]);
    offline.stop();
    const online = watched(old);
    await online.pass(4_000);
    expect(online.seen).toEqual([]);
    online.acknowledge();
    await online.pass(20_000);
    expect(online.seen).toEqual([]);
    online.stop();
  });

  it("is hidden at once when access to the edits comes into question, without saying that none is left, and comes back with them", async () => {
    const w = watched(null);
    w.type();
    await w.pass(6_000);
    w.lock();
    expect(w.seen).toEqual(["waiting", "hidden"]);
    await w.pass(60_000);
    expect(w.seen).toEqual(["waiting", "hidden"]);
    w.unlock({ first: 1, last: 1, lastId: "edit-1" });
    await w.pass(6_000);
    expect(w.seen).toEqual(["waiting", "hidden", "waiting"]);
    w.lock();
    w.unlock(null);
    await w.pass(60_000);
    expect(w.seen).toEqual(["waiting", "hidden", "waiting", "hidden"]);
    w.stop();
  });

  it("reads the rows a few times a second at most, and nothing once the page closed", async () => {
    const w = watched(null);
    for (let key = 0; key < 100; key++) {
      w.type(true);
      await w.pass(20);
    }
    expect(w.reads()).toBeLessThanOrEqual(10);
    w.stop();
    const reads = w.reads();
    w.type();
    await w.pass(60_000);
    expect(w.reads()).toBe(reads);
    expect(w.seen).toEqual([]);
  });
});

describe("the rows it reads", () => {
  const read = (d: Awaited<ReturnType<typeof device>>, id = "p") => d.drafts["unsentRows"](id);
  /** An edit of the editor's on what the server has of the page. */
  const edited = (d: Awaited<ReturnType<typeof device>>, text: string) => {
    const mine = author();
    mine.receive(d.server.snapshot("p").update);
    return mine.append(text);
  };

  it("are the editor's until the server acknowledged them, whatever became of the request", async () => {
    const d = await device([page("p")]);
    d.server.web("p", author().append("alpha"));
    await d.download(d.server.snapshot("p").update);
    expect(await read(d)).toBeNull();
    await d.type(edited(d, "typed"), "typed");
    await d.drafts.journal.settled();
    expect(await read(d)).toMatchObject({ first: expect.any(Number), lastId: expect.any(String) });
    // The server took it and its reply was lost: this iPad does not know, and does not say it is sent.
    d.loseReplies(1);
    await d.flush();
    expect(d.server.text("p")).toContain("typed");
    expect(await read(d)).not.toBeNull();
    await d.flush();
    expect(await read(d)).toBeNull();
  });

  it("are not those that only give back text the server lost", async () => {
    const d = await device([page("p")]);
    d.server.web("p", author().append("alpha"));
    await d.download(d.server.snapshot("p").update);
    const target = { pageId: "p", session: d.session(), generation: d.generation() };
    await d.drafts.journal.queue({ ...target, update: edited(d, "lost"), typed: "", record: emptyRecord("server"), server: true });
    await d.drafts.journal.settled();
    expect(await d.rows()).toHaveLength(1);
    expect(await read(d)).toBeNull();
  });

  it("are nothing, not none, while the page's edits are locked", async () => {
    const d = await device([page("p")], { team: true });
    d.server.web("p", author().append("alpha"));
    await d.download(d.server.snapshot("p").update);
    await d.type(edited(d, "typed"), "typed");
    await d.drafts.journal.settled();
    await d.replica.write((tx) => markReset(tx, "grants_changed"));
    expect(await read(d)).toBeUndefined();
  });

  it("reach the page through the drafts' store, with the connection the app told it of", async () => {
    const d = await device([page("p")]);
    d.server.web("p", author().append("alpha"));
    await d.download(d.server.snapshot("p").update);
    await d.type(edited(d, "typed"), "typed");
    await d.drafts.journal.settled();
    d.drafts.setOffline(true);
    const seen: unknown[] = [];
    const stop = d.drafts.watchUnsent("p", (status, sent) => seen.push([status, sent]));
    await vi.waitFor(() => expect(seen).toEqual([["offline", false]]));
    d.drafts.setOffline(false);
    expect(seen.at(-1)).toEqual(["waiting", false]);
    expect(d.requests).toEqual([]);
    expect(d.snapshots).toEqual([]);
    await d.flush();
    await vi.waitFor(() => expect(seen.at(-1)).toEqual([undefined, true]));
    stop();
  });
});
