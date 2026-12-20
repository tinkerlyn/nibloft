import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { apiError } from "../../src/connection/errors";
import { pendingFileWork } from "../../src/file/queue";
import type { MobileCatalogEntry, MobileCatalogWatermark } from "../../src/reuse/contracts";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type CommandDraft, type SyncTransport } from "../../src/sync";
import { pendingSyncWork, targetId } from "../../src/sync/outbox";
import type { PageFrame } from "../../src/sync/types";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

// How the planner groups a queue that mixes the two command routes with commands the account can no longer send:
// the requests in order with their commands, the revisions it reads, what it refuses and why, and the state after
// each pass. Each queue runs with single revision reads and with the batched reader. Where this differs from
// main before batched revisions, the comment on the queue says what main sent.

const generation = "a".repeat(32);
const workspaceId = "workspace";
const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } as const;
const space = { type: "space", id: workspaceId, name: "Space", kind: "shared", icon: null, role: "owner", order: 0 } as const;
const frame = (id: string): PageFrame => ({
  type: "page",
  id,
  workspaceId,
  parentId: null,
  title: id,
  icon: null,
  pageType: null,
  kind: "page",
  role: "full",
  position: 0,
  tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
});
const context = { generation, session: "session-a" };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Queue tokens: C<n> rename of a readable page; X<n> rename of a page the account lost (404);
 * P<n> notification.read on a readable page; Q<n> notification.read on a page that left the catalog;
 * N<n> page.create; R<n>@N<m> rename of the page N<m> creates, depending on it; D<n>@X<m> second rename of
 * the lost page X<m>, depending on X<m>; T<n>@N<m> trash of N<m> depending on it.
 */
async function run(tokens: string[], batched: boolean) {
  const root = makeTestTempDir("nibloft-planner-routes-");
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  manager.registerUnsentWork(pendingSyncWork);
  manager.registerUnsentWork(pendingFileWork);
  cleanups.push(() => removeTestTempDir(root));
  const now = Date.now();
  const readable = tokens.filter((t) => /^[CP]/.test(t)).map((t) => "page-" + t);
  const frames: MobileCatalogEntry[] = [{ ...sidebar, hidden: [] }, space, ...readable.map(frame)];
  const lost = new Set<string>();
  const label = new Map<string, string>();
  const requests: string[] = [];
  const watermark = (): MobileCatalogWatermark => ({ incarnation: generation, seq: "1", frameCount: frames.length, proof: "a".repeat(43) });
  const answer = (id: string) => {
    if (lost.has(id)) throw apiError(404, { error: "not_found", message: "Not found" });
    return { incarnation: generation, id, revision, fields: { title: { revision, value: id } } };
  };
  const applied = (commands: { id: string; type: string; payload: unknown }[]) =>
    commands.map((command) => ({ id: command.id, outcome: "applied" as const, target: { id: targetId(command as never), fields: {}, revision } }));
  const transport: SyncTransport = {
    session: async () => "session-a",
    supportsSidebarCommands: () => true,
    snapshot: async () => ({ entries: frames, watermark: watermark(), nextCursor: null }),
    changes: async () => ({
      cursor: { stream: "catalog" as const, generation, position: "done" },
      more: false,
      watermark: watermark(),
      fingerprintVersion: 1 as const,
      changes: [],
    }),
    async revisions(id) {
      requests.push("rev:" + (label.get(id) ?? id));
      return answer(id);
    },
    async commands({ commands }) {
      requests.push("commands[" + commands.map((c) => label.get(c.id) ?? c.id).join(",") + "]");
      return { incarnation: generation, outcomes: applied(commands) };
    },
    personal: {
      support: () => ({ stream: false, pages: false, comments: false, notifications: true, reminders: true }),
      snapshot: async () => {
        throw new Error("unused");
      },
      changes: async () => {
        throw new Error("unused");
      },
      heads: async () => {
        throw new Error("unused");
      },
      page: async () => {
        throw new Error("unused");
      },
      async commands({ incarnation, commands }) {
        requests.push("personal[" + commands.map((c) => label.get(c.id) ?? c.id).join(",") + "]");
        return { incarnation, outcomes: applied(commands) };
      },
    },
  };
  if (batched) {
    transport.supportsRevisionsBatch = () => true;
    transport.revisionsBatch = async (ids) => {
      requests.push("revbatch:" + ids.map((id) => label.get(id) ?? id).join("+"));
      return {
        incarnation: generation,
        results: ids.map((id) => {
          if (lost.has(id)) return { status: 404, error: "not_found", message: "Not found" };
          const { incarnation: _, ...target } = answer(id);
          return { target };
        }),
      };
    };
  }
  const replica = await manager.open(testIdentity);
  cleanups.push(() => replica.close());
  const engine = SyncEngine.open(replica, {
    transport,
    randomBytes,
    now: () => now,
    digest: async (v) => createHash("sha256").update(v).digest(),
    jitter: () => 0.5,
  });
  await engine.sync();
  requests.length = 0;
  const ids = new Map<string, string>();
  for (const token of tokens) {
    const [head, dep] = token.split("@");
    const kind = head![0]!;
    let draft: CommandDraft;
    let effect = {};
    if (kind === "C" || kind === "X") {
      const page = kind === "C" ? "page-" + head : "lost-" + head;
      if (kind === "X") lost.add(page);
      draft = { type: "page.rename", payload: { id: page, title: head! }, base: { title: revision }, dependsOn: [] };
    } else if (kind === "P" || kind === "Q") {
      const pageId = kind === "P" ? "page-" + head : "gone-" + head;
      draft = { type: "notification.read", payload: { id: "n-" + head }, base: { read: revision }, dependsOn: [] } as CommandDraft;
      effect = { personal: { pageId, authorName: "" } };
    } else if (kind === "N") {
      const id = randomUUID();
      ids.set(head!, id);
      label.set(id, "page-" + head);
      draft = {
        type: "page.create",
        payload: { id, title: head!, workspaceId, parentId: null, pageType: "document", linkInParent: false },
        base: {},
        dependsOn: [],
      };
    } else if (kind === "R" || kind === "T") {
      const prerequisite = ids.get(dep!)!;
      const created = (
        JSON.parse(JSON.stringify(await replica.read("SELECT command FROM sync_outbox WHERE id = ?", [prerequisite]))) as { command: string }[]
      )[0];
      const pageIdOf = JSON.parse(created!.command).payload.id as string;
      draft =
        kind === "R"
          ? ({
              type: "page.rename",
              payload: { id: pageIdOf, title: head! },
              base: { title: { commandId: prerequisite } },
              dependsOn: [prerequisite],
            } as CommandDraft)
          : ({ type: "page.trash", payload: { id: pageIdOf }, base: {}, dependsOn: [prerequisite] } as CommandDraft);
    } else if (kind === "D") {
      const prerequisite = ids.get(dep!)!;
      draft = {
        type: "page.rename",
        payload: { id: "lost-" + dep, title: head! },
        base: { title: { commandId: prerequisite } },
        dependsOn: [prerequisite],
      } as CommandDraft;
    } else throw new Error(token);
    const id = await engine.enqueue(draft, effect, context);
    ids.set(head!, id);
    label.set(id, head!);
  }
  const passes: Pass[] = [];
  for (let pass = 0; pass < 8; pass++) {
    const before = requests.length;
    const state = await engine.sync();
    const notSent = (await engine.readNotSent()).map((entry) => (label.get(entry.command.id) ?? entry.command.id) + ":" + entry.reason);
    const queued = (
      (await replica.read("SELECT id, state FROM sync_outbox WHERE state IN ('queued','sent') ORDER BY sequence")) as { id: string; state: string }[]
    ).map(({ id, state }) => (label.get(id) ?? id) + ":" + state);
    const sent = requests.slice(before);
    passes.push({
      state: state.phase + "/" + ((state as { reason?: string }).reason ?? ""),
      sends: sent.filter((request) => !request.startsWith("rev")),
      reads: sent.filter((request) => request.startsWith("rev")),
      notSent,
      queued,
    });
    if (state.phase === "idle" && !queued.length) break;
  }
  return passes;
}

type Pass = { state: string; sends: string[]; reads: string[]; notSent: string[]; queued: string[] };

/** Each pass: its end state, the command requests in order, the revision reads (single, batched), and what is left. */
const EXPECTED: { name: string; queue: string; passes: (Omit<Pass, "reads"> & { reads: { direct: string[]; batched: string[] } })[] }[] = [
  {
    name: "alternate, all readable",
    queue: "C1 P1 C2 P2 C3 P3",
    passes: [
      {
        state: "retry/queue_remaining",
        sends: ["commands[C1]", "personal[P1]", "commands[C2]", "personal[P2]"],
        reads: { direct: [], batched: [] },
        notSent: [],
        queued: ["C3:queued", "P3:queued"],
      },
      {
        state: "idle/",
        sends: ["commands[C3]", "personal[P3]"],
        reads: { direct: [], batched: [] },
        notSent: [],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 commands[C1,C2,C3,C4] (idle/). Same refusals and order.
    name: "lost personal mid commands batch",
    queue: "C1 C2 Q1 C3 C4",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1,C2]", "commands[C3,C4]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "lost personal at start",
    queue: "Q1 C1 C2",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1,C2]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "lost personal at end",
    queue: "C1 C2 Q1",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1,C2]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "lost personal before a boundary",
    queue: "C1 Q1 P1 C2",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1]", "personal[P1]", "commands[C2]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "lost personal right after a boundary",
    queue: "C1 P1 Q1 C2",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1]", "personal[P1]", "commands[C2]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 personal[P1,P2,P3] (idle/). Same refusals and order.
    name: "lost commands mid personal batch",
    queue: "P1 X1 P2 P3",
    passes: [
      {
        state: "idle/",
        sends: ["personal[P1]", "personal[P2,P3]"],
        reads: { direct: ["rev:lost-X1"], batched: ["revbatch:lost-X1"] },
        notSent: ["X1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "lost commands mid commands batch",
    queue: "C1 X1 C2",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1,C2]"],
        reads: { direct: ["rev:lost-X1"], batched: ["revbatch:lost-X1"] },
        notSent: ["X1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 personal[P1,P2] commands[C1] (idle/). Same refusals and order.
    name: "lost commands then dependent",
    queue: "P1 X1 D1@X1 P2 C1",
    passes: [
      {
        state: "idle/",
        sends: ["personal[P1]", "personal[P2]", "commands[C1]"],
        reads: { direct: ["rev:lost-X1"], batched: ["revbatch:lost-X1"] },
        notSent: ["X1:access_changed", "D1:dependency_failed"],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 commands[C1,N1,R1,T1,C2] (idle/). Same refusals and order.
    name: "lost personal then create chain",
    queue: "C1 Q1 N1 R1@N1 T1@N1 C2",
    passes: [
      {
        state: "idle/",
        sends: ["commands[C1]", "commands[N1,R1,T1,C2]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "only lost left",
    queue: "Q1",
    passes: [
      {
        state: "idle/",
        sends: [],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "only lost commands left",
    queue: "X1",
    passes: [
      {
        state: "idle/",
        sends: [],
        reads: { direct: ["rev:lost-X1"], batched: ["revbatch:lost-X1"] },
        notSent: ["X1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 commands[C1,C2,C3,C4,C5,C6] (idle/). Same refusals and order.
    name: "alternating lost personal",
    queue: "C1 Q1 C2 Q2 C3 Q3 C4 Q4 C5 Q5 C6 Q6",
    passes: [
      {
        state: "retry/queue_remaining",
        sends: ["commands[C1]", "commands[C2]", "commands[C3]", "commands[C4]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed", "Q2:access_changed", "Q3:access_changed"],
        queued: ["Q4:queued", "C5:queued", "Q5:queued", "C6:queued", "Q6:queued"],
      },
      {
        state: "idle/",
        sends: ["commands[C5]", "commands[C6]"],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed", "Q2:access_changed", "Q3:access_changed", "Q4:access_changed", "Q5:access_changed", "Q6:access_changed"],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 personal[P1,P2,P3,P4,P5,P6] (idle/). Same refusals and order.
    name: "alternating lost commands",
    queue: "P1 X1 P2 X2 P3 X3 P4 X4 P5 X5 P6 X6",
    passes: [
      {
        state: "retry/queue_remaining",
        sends: ["personal[P1]", "personal[P2]", "personal[P3]", "personal[P4]"],
        reads: { direct: ["rev:lost-X1", "rev:lost-X2", "rev:lost-X3"], batched: ["revbatch:lost-X1", "revbatch:lost-X2", "revbatch:lost-X3"] },
        notSent: ["X1:access_changed", "X2:access_changed", "X3:access_changed"],
        queued: ["X4:queued", "P5:queued", "X5:queued", "P6:queued", "X6:queued"],
      },
      {
        state: "idle/",
        sends: ["personal[P5]", "personal[P6]"],
        reads: { direct: ["rev:lost-X4", "rev:lost-X5", "rev:lost-X6"], batched: ["revbatch:lost-X4", "revbatch:lost-X5", "revbatch:lost-X6"] },
        notSent: ["X1:access_changed", "X2:access_changed", "X3:access_changed", "X4:access_changed", "X5:access_changed", "X6:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "mixed lost both routes",
    queue: "C1 Q1 X1 P1 Q2 C2 X2 P2",
    passes: [
      {
        state: "retry/queue_remaining",
        sends: ["commands[C1]", "personal[P1]", "commands[C2]", "personal[P2]"],
        reads: { direct: ["rev:lost-X1", "rev:lost-X2"], batched: ["revbatch:lost-X1", "revbatch:lost-X2"] },
        notSent: ["Q1:access_changed", "X1:access_changed", "Q2:access_changed", "X2:access_changed"],
        queued: [],
      },
      {
        state: "idle/",
        sends: [],
        reads: { direct: [], batched: [] },
        notSent: ["Q1:access_changed", "X1:access_changed", "Q2:access_changed", "X2:access_changed"],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 commands[N1,R1,T1] (idle/). Same refusals and order.
    name: "chain split by lost personal",
    queue: "N1 Q1 R1@N1 T1@N1",
    passes: [
      {
        state: "idle/",
        sends: ["commands[N1]", "commands[R1,T1]"],
        reads: { direct: ["rev:page-N1"], batched: ["revbatch:page-N1"] },
        notSent: ["Q1:access_changed"],
        queued: [],
      },
    ],
  },
  {
    name: "chain split by readable personal",
    queue: "N1 P1 R1@N1 T1@N1",
    passes: [
      {
        state: "idle/",
        sends: ["commands[N1]", "personal[P1]", "commands[R1,T1]"],
        reads: { direct: ["rev:page-N1"], batched: ["revbatch:page-N1"] },
        notSent: [],
        queued: [],
      },
    ],
  },
  {
    // main sent: pass 1 personal[P1,P2] (idle/). Same refusals and order.
    name: "chain split by lost commands in personal batch",
    queue: "P1 X1 D1@X1 P2",
    passes: [
      {
        state: "idle/",
        sends: ["personal[P1]", "personal[P2]"],
        reads: { direct: ["rev:lost-X1"], batched: ["revbatch:lost-X1"] },
        notSent: ["X1:access_changed", "D1:dependency_failed"],
        queued: [],
      },
    ],
  },
];

it.each(
  EXPECTED.flatMap((expected) => [
    { ...expected, mode: "direct" as const },
    { ...expected, mode: "batched" as const },
  ]),
)("plans $name ($queue) with $mode revision reads", { timeout: 60_000 }, async ({ queue, passes, mode }) => {
  const actual = await run(queue.split(" "), mode === "batched");
  expect(actual).toEqual(passes.map(({ reads, ...pass }) => ({ ...pass, reads: reads[mode] })));
});
