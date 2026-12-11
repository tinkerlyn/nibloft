import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
// Model of threads and comments driven by two device sessions and browsers,
// with lost replies, duplicated batches, dependency reordering and server restarts on a file database.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import {
  mobileCommandResultsSchema,
  type MobileCommandOutcome,
  type MobilePersonalCommand,
  type MobilePersonalCommentThread,
  type MobilePersonalFrame,
  type MobilePersonalPage,
} from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { Client, inviteUser, setupAdmin } from "./helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";
import { edit, fingerprint, prefix, uuidAt } from "./mobile-personal-test-helpers.js";

const SEEDS = (process.env.PROBE_SEEDS ?? "1,2,3,4,5,6,7,8,9,10,11,12").split(",").map(Number);
const STEPS = Number(process.env.PROBE_STEPS ?? 90);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type MComment = { id: string; author: string; body: string; v: number };
type MThread = { id: string; resolved: boolean; rv: number; comments: MComment[] };
type Queued = { cmd: MobilePersonalCommand; expect?: string; baseV?: number; baseCmd?: string };

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup?.();
  cleanup = undefined;
});

it.each(SEEDS)(
  "replays queued and browser comment changes for seed %i",
  async (seed) => {
    const rand = rng(seed);
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-random-"));
    const dbFile = path.join(dataDir, "nibloft.db");
    const config = loadConfig({
      APP_SECRET: "test-secret-0123456789",
      APP_URL: "http://localhost:3000",
      DATA_DIR: dataDir,
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
    });
    let app: FastifyInstance = await buildApp({ db: openDb(dbFile), config });
    let pushes = 0;
    const spy = () => vi.spyOn(app.notifier, "push").mockImplementation(async () => void pushes++);
    spy();
    cleanup = async () => {
      await app.close();
      app.db.$client.close();
      removeTestTempDirSync(dataDir);
    };
    let admin = await setupAdmin(app);
    let anon = new Client(app);
    let other = await inviteUser(app, admin, { name: "Other", email: "other@example.test", password: "passphrase" });
    const adminId = await admin.id();
    const otherId = await other.id();
    const workspace = await admin.personalWorkspace();
    const pageId = await admin.createPage(workspace, "Model");
    expect((await admin.put(`/api/pages/${pageId}/shares`, { userId: otherId, role: "commenter" })).statusCode).toBe(200);
    const json = (res: LightMyRequestResponse, status = 200) => {
      expect(res.statusCode, res.body).toBe(status);
      return res.json();
    };
    const call = (device: TokenPair, route: string, input: unknown) => anon.post(prefix + route, input, bearer(device.access_token));
    const read = (device: TokenPair, route: string) => anon.request("GET", prefix + route, undefined, bearer(device.access_token));
    const devices = [await signInDevice(anon, admin), await signInDevice(anon, admin)];
    const first: MobilePersonalPage = json(await call(devices[0]!, "/snapshot", { limit: 200 }));
    const generation = first.cursor.generation;
    // Count notification rows ever written.
    app.db.$client.exec(
      `CREATE TABLE probe_notes (n INTEGER); CREATE TRIGGER probe_note AFTER INSERT ON comment_notifications BEGIN INSERT INTO probe_notes VALUES (1); END;`,
    );

    const model = new Map<string, MThread>();
    const queues: Queued[][] = [[], []];
    const lost: { device: number; batch: MobilePersonalCommand[]; outcomes: MobileCommandOutcome[] }[] = [];
    const divergences: string[] = [];
    const trace: string[] = [];
    const findComment = (id: string) => {
      for (const t of model.values()) {
        const c = t.comments.find((x) => x.id === id);
        if (c) return { t, c };
      }
    };
    const describe = (outcome: MobileCommandOutcome) => ("reason" in outcome ? `${outcome.outcome}/${outcome.reason}` : outcome.outcome);
    const fail = (msg: string) => {
      divergences.push(`step ${trace.length}: ${msg}`);
    };

    async function submit(device: number, batch: MobilePersonalCommand[]) {
      return mobileCommandResultsSchema.parse(json(await call(devices[device]!, "/commands", { incarnation: generation, commands: batch }))).outcomes;
    }
    async function offline(device: number) {
      const threads = new Map<string, MobilePersonalCommentThread>();
      let cursor: string | null = null;
      do {
        const page: { threads: MobilePersonalCommentThread[]; cursor: string | null } = json(
          await read(
            devices[device]!,
            `/comments/page?id=${pageId}&incarnation=${generation}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          ),
        );
        for (const t of page.threads) {
          const prev = threads.get(t.id);
          if (prev) prev.comments.push(...t.comments);
          else threads.set(t.id, { ...t, comments: [...t.comments] });
        }
        cursor = page.cursor;
      } while (cursor);
      return threads;
    }

    // Apply a batch's outcomes to the model in the server's visit order.
    function judge(batch: Queued[], outcomes: MobileCommandOutcome[]) {
      const byId = new Map(batch.map((q) => [q.cmd.id, q]));
      const out = new Map(outcomes.map((o) => [o.id, o]));
      const visited = new Set<string>();
      const order: Queued[] = [];
      const visit = (q: Queued) => {
        if (visited.has(q.cmd.id)) return;
        visited.add(q.cmd.id);
        for (const d of q.cmd.dependsOn) if (byId.has(d)) visit(byId.get(d)!);
        order.push(q);
      };
      batch.forEach(visit);
      const applied = new Map<string, MobileCommandOutcome>();
      const versionAfter = new Map<string, number>();
      for (const q of order) {
        const o = out.get(q.cmd.id)!;
        const { cmd } = q;
        const label = `${cmd.type} ${JSON.stringify(cmd.payload).slice(0, 80)} -> ${describe(o)}`;
        trace.push(label);
        if (cmd.dependsOn.some((d) => !applied.has(d) && byId.has(d))) {
          if (o.outcome !== "blocked") fail(`expected blocked: ${label}`);
          continue;
        }
        if (cmd.type === "comment.create") {
          if (o.outcome !== "applied") fail(`create not applied: ${label}`);
          else
            model.set(cmd.payload.id, {
              id: cmd.payload.id,
              resolved: false,
              rv: 0,
              comments: [{ id: cmd.payload.commentId, author: adminId, body: cmd.payload.body.trim(), v: 0 }],
            });
        } else if (cmd.type === "comment.reply") {
          const t = model.get(cmd.payload.id);
          if (!t) {
            if (!(o.outcome === "refused" && o.reason === "no_permission")) fail(`reply on missing thread: ${label}`);
          } else if (o.outcome !== "applied") fail(`reply not applied: ${label}`);
          else {
            t.comments.push({ id: String(o.target.fields.commentId!.value), author: adminId, body: cmd.payload.body.trim(), v: 0 });
            if (t.resolved) {
              t.resolved = false;
              t.rv++;
            }
          }
        } else if (cmd.type === "comment.edit") {
          const found = findComment(cmd.payload.id);
          if (!found) {
            if (!(o.outcome === "refused" && o.reason === "target_deleted")) fail(`edit of missing comment: ${label}`);
            continue;
          }
          const fresh = q.baseCmd ? applied.has(q.baseCmd) && found.c.v === versionAfter.get(q.baseCmd) : found.c.v === q.baseV;
          if (fresh && o.outcome !== "applied") fail(`fresh edit not applied: ${label} v=${found.c.v} base=${q.baseV}`);
          if (!fresh && o.outcome !== "conflicted") fail(`stale edit not conflicted: ${label} v=${found.c.v} base=${q.baseV}`);
          if (o.outcome === "conflicted" && (o.current.fields.body?.value as string) !== found.c.body) fail(`conflict current differs: ${label}`);
          if (o.outcome === "applied") {
            found.c.body = cmd.payload.body.trim();
            found.c.v++;
            versionAfter.set(cmd.id, found.c.v);
            if (o.target.fields.body?.value !== found.c.body) fail(`edit target value: ${label}`);
          }
        } else if (cmd.type === "comment.delete") {
          const found = findComment(cmd.payload.id);
          if (!found) {
            if (!(o.outcome === "refused" && o.reason === "target_deleted")) fail(`delete of missing comment: ${label}`);
            continue;
          }
          if (o.outcome !== "applied") fail(`delete not applied: ${label}`);
          else {
            found.t.comments = found.t.comments.filter((x) => x.id !== cmd.payload.id);
            if (!found.t.comments.length) model.delete(found.t.id);
          }
        } else if (cmd.type === "comment.resolve") {
          const t = model.get(cmd.payload.id);
          if (!t) {
            if (!(o.outcome === "refused" && o.reason === "no_permission")) fail(`resolve on missing thread: ${label}`);
            continue;
          }
          const fresh = q.baseCmd ? applied.has(q.baseCmd) && t.rv === 0 : t.rv === q.baseV;
          if (fresh && o.outcome !== "applied") fail(`fresh resolve not applied: ${label}`);
          if (o.outcome === "applied") {
            t.resolved = cmd.payload.resolved;
            t.rv++;
          } else if (o.outcome !== "conflicted") fail(`resolve outcome: ${label}`);
        }
        if (o.outcome === "applied") applied.set(cmd.id, o);
      }
    }

    // Replays must not change the model; compare with what the model allows.
    function judgeReplay(
      device: number,
      original: { device: number; batch: MobilePersonalCommand[]; outcomes: MobileCommandOutcome[] },
      outcomes: MobileCommandOutcome[],
    ) {
      original.batch.forEach((cmd, i) => {
        const was = original.outcomes[i]!;
        const now = outcomes[i]!;
        const exists =
          cmd.type === "comment.create"
            ? model.has(cmd.payload.id)
            : cmd.type === "comment.edit"
              ? !!findComment(cmd.payload.id)
              : cmd.type === "comment.delete"
                ? true
                : !!model.get(cmd.payload.id);
        const label = `replay(${original.device}->${device}) ${cmd.type} was ${describe(was)} now ${describe(now)}`;
        trace.push(label);
        const depFailed = cmd.dependsOn.some((dep) => {
          const j = original.batch.findIndex((x) => x.id === dep);
          return j >= 0 && outcomes[j]!.outcome !== "applied";
        });
        if (depFailed && now.outcome === "blocked") return;
        if (device !== original.device && (cmd.type === "comment.resolve" || cmd.type === "comment.reply")) {
          // Pre-existing: resolve has no account key, and a reply replays live thread state.
          if (
            cmd.type === "comment.reply" &&
            was.outcome === "applied" &&
            now.outcome === "applied" &&
            now.target.fields.commentId?.value !== was.target.fields.commentId?.value
          )
            fail(`reply replay created another comment: ${label}`);
          return;
        }
        if (was.outcome === "applied") {
          if (exists) {
            if (now.outcome !== "applied") {
              // A reply's comment can be deleted while its thread lives on.
              if (!(cmd.type === "comment.reply" && now.outcome === "refused" && now.reason === "target_deleted")) fail(`applied replay changed: ${label}`);
            } else if (device === original.device && JSON.stringify(now) !== JSON.stringify(was)) fail(`same-session replay differs: ${label}`);
            else if (
              device !== original.device &&
              JSON.stringify(Object.values(now.target.fields).map((f) => f.value)) !== JSON.stringify(Object.values(was.target.fields).map((f) => f.value))
            )
              fail(`cross-session replay values differ: ${label}`);
          } else if (now.outcome === "applied" && cmd.type !== "comment.delete") fail(`replay of undone write applied: ${label}`);
        }
        if (device === original.device && was.outcome !== "applied" && was.outcome !== "conflicted" && JSON.stringify(now) !== JSON.stringify(was))
          fail(`stored refusal changed: ${label}`);
      });
    }

    async function check(full: boolean) {
      const sqlite = app.db.$client;
      const threads = sqlite.prepare("SELECT id, resolved_at IS NOT NULL AS resolved FROM comment_threads WHERE page_id = ? ORDER BY id").all(pageId);
      const comments = sqlite
        .prepare("SELECT c.id, c.thread_id, c.author_id, c.body FROM comments c JOIN comment_threads t ON t.id = c.thread_id WHERE t.page_id = ? ORDER BY c.id")
        .all(pageId);
      const mThreads = [...model.values()].map((t) => ({ id: t.id, resolved: t.resolved ? 1 : 0 })).sort((a, b) => a.id.localeCompare(b.id));
      const mComments = [...model.values()]
        .flatMap((t) => t.comments.map((c) => ({ id: c.id, thread_id: t.id, author_id: c.author, body: c.body })))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (JSON.stringify(threads) !== JSON.stringify(mThreads)) fail(`threads table ${JSON.stringify(threads)} != model ${JSON.stringify(mThreads)}`);
      if (JSON.stringify(comments) !== JSON.stringify(mComments)) fail(`comments table differs (db ${comments.length}, model ${mComments.length})`);
      const views = full ? [0, 1] : [Math.floor(rand() * 2)];
      for (const d of views) {
        const view = await offline(d);
        const shape = [...view.values()]
          .map((t) => ({ id: t.id, resolved: t.resolvedAt ? 1 : 0, comments: t.comments.map((c) => [c.id, c.body, !!c.target === (c.authorId === adminId)]) }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const expected = [...model.values()]
          .map((t) => ({ id: t.id, resolved: t.resolved ? 1 : 0, comments: t.comments.map((c) => [c.id, c.body, true]) }))
          .sort((a, b) => a.id.localeCompare(b.id));
        if (JSON.stringify(shape) !== JSON.stringify(expected))
          fail(`offline view of device ${d} differs: ${JSON.stringify(shape).slice(0, 400)} vs ${JSON.stringify(expected).slice(0, 400)}`);
      }
    }

    let replica: { frames: MobilePersonalFrame[]; cursor: MobilePersonalPage["cursor"] } | undefined;
    async function checkReplica(device: number, fresh: boolean) {
      let frames: MobilePersonalFrame[];
      let cursor: MobilePersonalPage["cursor"];
      if (fresh || !replica) {
        frames = [];
        let page: MobilePersonalPage = json(await call(devices[device]!, "/snapshot", { limit: 200 }));
        for (;;) {
          for (const ch of page.changes) if (ch.op === "upsert") frames.push(ch.frame);
          if (!page.more) break;
          page = json(await call(devices[device]!, "/snapshot", { cursor: page.cursor, limit: 200 }));
        }
        cursor = page.cursor;
      } else {
        frames = [...replica.frames];
        let page: MobilePersonalPage = json(await call(devices[device]!, "/changes", { cursor: replica.cursor, baseline: fingerprint(replica.frames) }));
        for (;;) {
          for (const ch of page.changes) {
            if (ch.op === "upsert") frames.push(ch.frame);
            else {
              const mask = Buffer.from(ch.mask, "base64url");
              for (let i = replica.frames.length - 1; i >= 0; i--) if (mask[i >> 3]! & (1 << (i % 8))) frames.splice(i, 1);
            }
          }
          if (!page.more) break;
          page = json(await call(devices[device]!, "/changes", { cursor: page.cursor }));
        }
        cursor = page.cursor;
      }
      replica = { frames, cursor };
      const keys = frames.map((f) => `${f.kind}:${f.id}`);
      if (new Set(keys).size !== keys.length) fail(`replica has duplicate keys`);
      for (const f of frames.filter((f) => f.pageId === pageId)) {
        if (f.kind === "thread") {
          const t = model.get(f.id);
          if (!t) fail(`replica has deleted thread ${f.id}`);
          else if (!!f.value.resolvedAt !== t.resolved) fail(`replica thread resolved differs ${f.id}`);
        }
        if (f.kind === "comment") {
          const m = findComment(f.id);
          if (!m) fail(`replica has deleted comment ${f.id}`);
          else if (f.value.body !== m.c.body) fail(`replica comment body differs ${f.id}`);
          else if (!!f.target !== (m.c.author === adminId)) fail(`replica comment target ${f.id}`);
        }
      }
      for (const t of model.values()) {
        if (t.comments.some((c) => c.author === adminId) && !keys.includes(`thread:${t.id}`)) fail(`replica misses participated thread ${t.id}`);
        for (const c of t.comments) if (keys.includes(`thread:${t.id}`) && !keys.includes(`comment:${c.id}`)) fail(`replica misses comment ${c.id}`);
      }
    }

    async function restart() {
      await app.close();
      app.db.$client.close();
      app = await buildApp({ db: openDb(dbFile), config });
      const reconnect = (previous: Client) => Object.assign(new Client(app), { cookie: previous.cookie });
      [admin, anon, other] = [admin, anon, other].map(reconnect) as [Client, Client, Client];
      spy();
      trace.push("restart");
    }

    const ownComments = () => [...model.values()].flatMap((t) => t.comments.filter((c) => c.author === adminId).map((c) => ({ t, c })));
    const otherComments = () => [...model.values()].flatMap((t) => t.comments.filter((c) => c.author === otherId).map((c) => ({ t, c })));
    const sendPrevalidated = async (d: number, batch: Queued[], shuffle: boolean) => {
      const order = shuffle ? [...batch].sort(() => rand() - 0.5) : batch;
      const cmds = order.map((q) => q.cmd);
      const dup = rand() < 0.15;
      const sent = dup ? [...cmds, ...cmds] : cmds;
      const outcomes = await submit(d, sent);
      if (dup) {
        cmds.forEach((c, i) => {
          if (JSON.stringify(outcomes[i]) !== JSON.stringify(outcomes[i + cmds.length])) fail(`duplicate in batch differs for ${c.type}`);
        });
      }
      const base = outcomes.slice(0, cmds.length);
      judge(order, base);
      if (rand() < 0.35) lost.push({ device: d, batch: cmds, outcomes: base });
    };

    let replicaChecks = 0;
    for (let step = 0; step < STEPS; step++) {
      const r = rand();
      const d = Math.floor(rand() * 2);
      const q = queues[d]!;
      if (r < 0.16) {
        // queue a create, maybe with a dependent reply and delete
        const cmd = edit("comment.create", { id: randomUUID(), commentId: randomUUID(), pageId, body: `c${step}` }, {}, uuidAt());
        q.push({ cmd });
        if (rand() < 0.4) q.push({ cmd: edit("comment.reply", { id: cmd.payload.id, body: `r${step}` }, {}, uuidAt(), [cmd.id]) });
        if (rand() < 0.2) q.push({ cmd: edit("comment.delete", { id: cmd.payload.commentId }, {}, uuidAt(), [cmd.id]) });
        if (rand() < 0.3)
          q.push({
            cmd: edit("comment.resolve", { id: cmd.payload.id, resolved: true }, { resolved: { commandId: cmd.id } }, uuidAt(), [cmd.id]),
            baseCmd: cmd.id,
          });
      } else if (r < 0.26 && model.size) {
        const t = pick([...model.values()]);
        q.push({ cmd: edit("comment.reply", { id: t.id, body: `r${step}` }) });
      } else if (r < 0.42 && ownComments().length) {
        const { c } = pick(ownComments());
        const view = await offline(d);
        const target = [...view.values()].flatMap((t) => t.comments).find((x) => x.id === c.id)?.target;
        if (target) {
          const prior = [...q].reverse().find((x) => x.cmd.type === "comment.edit" && x.cmd.payload.id === c.id);
          if (prior && rand() < 0.7) {
            q.push({
              cmd: edit("comment.edit", { id: c.id, body: `e${step}` }, { body: { commandId: prior.cmd.id } }, uuidAt(), [prior.cmd.id]),
              baseCmd: prior.cmd.id,
            });
          } else q.push({ cmd: edit("comment.edit", { id: c.id, body: `e${step}` }, { body: target.fields.body!.revision }), baseV: c.v });
        }
      } else if (r < 0.5 && ownComments().length) {
        q.push({ cmd: edit("comment.delete", { id: pick(ownComments()).c.id }) });
      } else if (r < 0.56 && model.size) {
        const t = pick([...model.values()]);
        const view = await offline(d);
        const base = view.get(t.id)?.target?.fields.resolved?.revision;
        if (base) q.push({ cmd: edit("comment.resolve", { id: t.id, resolved: !t.resolved }, { resolved: base }), baseV: t.rv });
      } else if (r < 0.7) {
        // sync one device's queue
        if (q.length) {
          const batch = q.splice(0, q.length);
          // Fix expected freshness of chained edits at send time: a chained edit is fresh if its prior applied.
          await sendPrevalidated(d, batch, rand() < 0.5);
        }
      } else if (r < 0.8 && lost.length) {
        // resend a batch whose reply was lost, to the same or the other session
        const entry = pick(lost);
        const target = rand() < 0.6 ? entry.device : 1 - entry.device;
        const outcomes = await submit(target, entry.batch);
        judgeReplay(target, entry, outcomes);
        await checkTablesOnly();
      } else if (r < 0.93) {
        // browser action
        const who = rand() < 0.5 ? admin : other;
        const whoId = who === admin ? adminId : otherId;
        const k = rand();
        if (k < 0.3) {
          const t = json(await who.post(`/api/pages/${pageId}/comments`, { body: `b${step}` })).thread;
          model.set(t.id, { id: t.id, resolved: false, rv: 0, comments: [{ id: t.comments[0].id, author: whoId, body: `b${step}`, v: 0 }] });
          trace.push("browser create");
        } else if (k < 0.5 && model.size) {
          const t = pick([...model.values()]);
          const res = json(await who.post(`/api/comments/threads/${t.id}/replies`, { body: `br${step}` })).thread;
          t.comments.push({ id: res.comments.at(-1).id, author: whoId, body: `br${step}`, v: 0 });
          if (t.resolved) {
            t.resolved = false;
            t.rv++;
          }
          trace.push("browser reply");
        } else if (k < 0.7) {
          const mine = who === admin ? ownComments() : otherComments();
          if (mine.length) {
            const { c } = pick(mine);
            json(await who.patch(`/api/comments/${c.id}`, { body: `be${step}` }));
            c.body = `be${step}`;
            c.v++;
            trace.push("browser edit");
          }
        } else if (k < 0.85) {
          const mine = who === admin ? ownComments() : otherComments();
          if (mine.length) {
            const { t, c } = pick(mine);
            json(await who.delete(`/api/comments/${c.id}`));
            t.comments = t.comments.filter((x) => x.id !== c.id);
            if (!t.comments.length) model.delete(t.id);
            trace.push("browser delete");
          }
        } else if (model.size) {
          const t = pick([...model.values()]);
          json(await who.post(`/api/comments/threads/${t.id}/resolve`, { resolved: !t.resolved }));
          t.resolved = !t.resolved;
          t.rv++;
          trace.push("browser resolve");
        }
      } else if (r < 0.96) {
        await restart();
      } else {
        // replica check (rate limited to 12 batches per minute per session)
        if (replicaChecks < 9) {
          replicaChecks++;
          await checkReplica(0, false);
        }
      }
      await check(false);
    }
    // flush queues
    for (const d of [0, 1]) if (queues[d]!.length) await sendPrevalidated(d, queues[d]!.splice(0), false);
    for (const entry of lost) judgeReplay(entry.device, entry, await submit(entry.device, entry.batch));
    await check(true);
    await restart();
    await checkReplica(0, true);
    const notes = app.db.$client.prepare("SELECT count(*) FROM probe_notes").pluck().get() as number;
    if (pushes !== notes) fail(`push count ${pushes} != notifications written ${notes}`);
    expect(divergences, trace.slice(-25).join("\n")).toEqual([]);

    async function checkTablesOnly() {
      const before = divergences.length;
      await check(false);
      if (divergences.length > before) trace.push("(divergence after replay)");
    }
  },
  60_000,
);
