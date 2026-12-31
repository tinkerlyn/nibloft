import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import type { ReminderFrame } from "../../src/notices/model";
import type { DeviceNotice } from "../../src/reuse/notices";
import type { MobilePersonalFrame } from "../../src/reuse/personal";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { base64url } from "../../src/sync/catalog";
import { acknowledge, planBatch } from "../../src/sync/outbox";
import type { CommandContext } from "../../src/sync/types";
import type { Replica } from "../../src/storage";
import { catalog, generation, identity, now, page, space } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const fp = (n: number) => base64url(new Uint8Array(32).fill(n));
const revision = (version: number) => version + ".0." + "a".repeat(64) + "." + "b".repeat(64);
export const reminder = (id: string, pageId: string, at: number, version = 1): ReminderFrame => ({
  kind: "reminder",
  id,
  pageId,
  fingerprint: fp(version),
  value: { id, pageId, pageTitle: pageId, pageIcon: null, text: id, date: "2027-03-14T09:00", remindAt: new Date(at).toISOString(), due: false },
  target: { id, revision: "target", fields: { dismissed: { value: false, revision: revision(version) } } },
});

type NoticeFrame = Extract<MobilePersonalFrame, { kind: "notice" }>;
export const notice = (id: string, pageId: string, at: number, value: Partial<Omit<DeviceNotice, "page">> & { page?: Partial<DeviceNotice["page"]> } = {}): NoticeFrame => ({
  kind: "notice",
  id,
  pageId,
  fingerprint: fp(id.length + 10),
  value: {
    id,
    kind: "mention",
    actorName: "Ada",
    automatic: false,
    comment: { threadId: "thread", excerpt: "Review this", count: 1 },
    came: new Date(at).toISOString(),
    read: false,
    laterUntil: null,
    doneAt: null,
    ...value,
    page: { title: pageId, icon: null, kind: "page", key: null, databaseId: null, source: null, ...value.page },
  },
});

export const state = (position: string, session = "session") => ({
  session,
  cursor: { stream: "personal" as const, generation, position },
  limited: [],
  notices: true,
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** An account of an iPad with two pages in its catalog, which can be opened again like after the app was killed. */
export async function fixture(personal?: SyncTransport["personal"]) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-notices-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const clock = { now };
  const transport: SyncTransport = {
    session: async () => "session",
    snapshot: vi.fn(),
    changes: vi.fn(),
    commands: vi.fn(),
    revisions: vi.fn(),
    ...(personal && { personal }),
  };
  async function open(account = identity) {
    const replica = await new ReplicaManager(nodeSql, files).open(account);
    cleanup.push(() => replica.close());
    return {
      replica,
      engine: SyncEngine.open(replica, { transport, digest: async (bytes) => createHash("sha256").update(bytes).digest(), now: () => clock.now, randomBytes }),
    };
  }
  const { replica, engine } = await open();
  await catalog(replica, [space(), { ...page("download"), role: "viewer" }, page("catalog-only")]);
  return { replica, engine, open, clock };
}

const here: CommandContext = { session: "session", generation };
/** What the iPad would send now to a server with the one inbox, or without. */
export const plan = (replica: Replica, { context = here, notices = true, views = false, time = now } = {}) =>
  planBatch(replica, context, async () => true, new Set(), { now: () => time, randomBytes }, async () => undefined, 100, { stream: true, notices, watchedViews: views } as never);
/** The server's answer to the first of them. */
export const answer = (replica: Replica, batch: Awaited<ReturnType<typeof plan>>, outcome: object) =>
  acknowledge(replica, batch, here, { incarnation: generation, outcomes: [{ id: batch[0]!.command.id, ...outcome }] } as never, new Set(), now);
