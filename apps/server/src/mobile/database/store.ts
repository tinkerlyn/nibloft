import { createHash, randomBytes } from "node:crypto";
import {
  currentLocale,
  DATABASE_EVALUATOR_REVISION,
  mobileDatabaseFrameKey,
  t,
  type MobileDatabaseChange,
  type MobileDatabaseCursor,
  type MobileDatabasePage,
  type MobileDatabasePropertyRevisions,
  type MobileDatabaseReset,
} from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import { canReadAs } from "../../databases.js";
import { startedOver, turnNow } from "../../formula-turns.js";
import { HttpError } from "../../http.js";
import { catalogCursors } from "../changes/cursor.js";
import { observeMobileWatermark } from "../changes/generation.js";
import { openSections } from "../../presentations.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { databaseCheckpoints } from "./checkpoints.js";
import { canSlice, databaseDeltaProjection, eventFrameKeys, frameDelta, frameDigest } from "./delta.js";
import { settledDatabaseCommands } from "../commands/database-receipts.js";
import { propertyRevisions } from "../commands/database.js";
import { createRevisions } from "../commands/revisions.js";
import { databaseFrameIndex, type DeltaHead, type FrameDelta, type IndexedFrame } from "./frame-index.js";
import { MAX_BYTES, MAX_DATABASES, PAGE_BYTES, tooLarge } from "./limits.js";
import { projectDatabase, selectionAccess, selectionLayout, type DatabaseSelection, type SelectionAccess } from "./projection.js";
import { databaseDeltaJournal, databaseRevisions } from "./revisions.js";

const ACTIVE_TTL = 60_000;
const ACTIVE_MAX_AGE = 10 * 60_000;
const RETRY_TTL = 15 * 60_000;
const DEVICE_STATES = 16;
const DEVICE_BYTES = 16 * 1024 * 1024;
const ACCOUNT_STATES = 24;
const ACCOUNT_BYTES = 24 * 1024 * 1024;
/** Enough for two databases on screen that change all the time, each asked about every four seconds. */
const BUILDS_PER_MINUTE = 40;
const PROCESS_STATES = 192;
const PROCESS_BYTES = 192 * 1024 * 1024;
const CHECKPOINT_BYTES = 64 * 1024;

type Mode = "projection" | "changes";
type Projection = ReturnType<typeof projectDatabase>;
type PageOperation = { change: MobileDatabaseChange; size: number };
type Scope = Pick<SelectionAccess, "role" | "canEditViews"> & {
  /** Of a copy of a part: what `PartAccess.grants` said. */
  grants?: string;
};
const scopeOf = ({ role, canEditViews, part }: SelectionAccess): Scope => ({ role, canEditViews, ...(part && { grants: part.grants }) });
type Environment = Pick<Projection, "locale" | "timeZone" | "evaluatedAt">;
type Revisions = {
  source: string;
  dependencies: Record<string, string>;
  people: string;
  plugins: string;
  /** Of a row's copy: which rows its columns and its presentation document name depends on more pages than the dependencies. */
  layout?: string;
  /** Of the databases that sections of the page of an item show, those that are open to them. */
  sections?: string;
  /** What `RowRights.grants` said: which rows they may change can differ without a change to any. */
  rights?: string;
};

/** Of what a device has. Raised when frames change their form: every device then loads its copies again completely. */
const FORMAT = 9;

interface Checkpoint extends Environment {
  format: typeof FORMAT;
  evaluatorRevision: number;
  digestAt: number;
  mode: Mode;
  scope: Scope;
  /** As the device has it: numbered for its person alone. */
  watermark: MobileDatabasePage["watermark"];
  /** Where the clock of all databases stood, for the receipts of commands. An older checkpoint has it in its watermark. */
  seq?: string;
  count: number;
  frameCount: number;
  /** Of the related databases, what `CanRead.grants` said: a share of some rows that ends is noticed too. */
  permissions: [string, boolean | string][];
  /** The former projects whose keys the device has because it may read them: a key goes when the project is no longer readable. */
  projects?: string[];
  revisions: Revisions;
  journal?: string;
  /** Short digests of the column proofs the device has once it applied this. */
  proofs?: ProofDigests;
}

type Proofs = NonNullable<MobileDatabasePage["propertyRevisions"]>;
type ProofDigests = { order?: string; properties: Record<string, string> };

interface Batch {
  checkpoint: Checkpoint;
  originalRevisions: Revisions;
  account: string;
  session: string;
  selection: string;
  from?: string;
  startedAt: number;
  expires: number;
  bytes: number;
  visibleDependencies: string[];
  replace?: true;
  pending?: {
    operations: PageOperation[];
    rowParents: string;
    sparse?: true;
    changed: IndexedFrame[];
    removed: string[];
    expectedHead?: string;
    full: boolean;
    delta?: DeltaHead;
  };
  /** The proofs that go with the last page, also when it is asked for again. */
  proofs?: Proofs;
  last?: { offset: number; changes: MobileDatabaseChange[] };
}

const invalid = () => new HttpError(400, "invalid_input", t("error.invalidInput"));
const reset = (reason: MobileDatabaseReset["reason"], generation: string) =>
  new HttpError(409, "database_projection_reset", t("error.databaseProjectionReset"), { reason, generation });
const accessFailure = (error: unknown) => error instanceof HttpError && error.statusCode === 404;
const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const throttled = (until: number, now: number) =>
  new HttpError(429, "too_many_requests", t("error.tooManyRequests"), { retryAfter: Math.max(1, Math.ceil((until - now) / 1000)) });

const readAt = (checkpoint: Checkpoint) => checkpoint.seq ?? checkpoint.watermark.seq;

function replyPage(checkpoint: Checkpoint, cursor: MobileDatabaseCursor, changes: MobileDatabaseChange[] = []): MobileDatabasePage {
  return {
    evaluatorRevision: checkpoint.evaluatorRevision,
    locale: checkpoint.locale,
    timeZone: checkpoint.timeZone,
    evaluatedAt: checkpoint.evaluatedAt,
    watermark: checkpoint.watermark,
    staleDependencies: [],
    cursor,
    more: false,
    changes,
  };
}

const shortDigest = (value: string) => createHash("sha256").update(value).digest("base64url").slice(0, 12);

/** The proofs that aren't the ones already sent, and what the device has with them. */
function changedProofs({ order, properties }: MobileDatabasePropertyRevisions, sent?: ProofDigests) {
  const digests: ProofDigests = { order: shortDigest(order), properties: {} };
  const changed: Proofs = { ...(digests.order !== sent?.order && { order }), properties: {} };
  for (const [id, proof] of Object.entries(properties)) {
    digests.properties[id] = shortDigest(proof.property + proof.cells);
    if (digests.properties[id] !== sent?.properties[id]) changed.properties[id] = proof;
  }
  return { digests, changed: changed.order || Object.keys(changed.properties).length ? changed : undefined };
}

interface StoreOptions {
  fullProjection?: boolean;
  batchId?: () => string;
}

export function createDatabaseStore(db: Db, secret: string, options: StoreOptions = {}) {
  const versions = databaseRevisions(db.$client);
  const checkpoints = databaseCheckpoints(db.$client);
  const index = databaseFrameIndex(db.$client);
  const journal = databaseDeltaJournal(db.$client);
  const projectDelta = databaseDeltaProjection(db.$client, journal, index);
  /** Of these rows, whether one is gone for good that the columns of these databases still name: what an option is offered for. */
  const namesGone = db.$client.prepare<[rows: string, databases: string]>(`
    SELECT 1 FROM json_each(?) gone CROSS JOIN database_properties p
    WHERE NOT EXISTS (SELECT 1 FROM pages WHERE id = gone.value)
      AND p.database_id IN (SELECT value FROM json_each(?)) AND instr(json(p.config), gone.value)
    LIMIT 1
  `);
  const movedRows = db.$client.prepare<[string], { parentId: string | null }>(`
    SELECT DISTINCT p.parent_id AS parentId
    FROM json_each(?) j JOIN pages p ON p.id = j.value ->> 0
    WHERE p.parent_id IS NOT (j.value ->> 1)
    LIMIT ${MAX_DATABASES + 1}
  `);
  const batches = new Map<string, Batch>();
  const buildLimits = new Map<string, { count: number; until: number }>();
  let bytes = 0;
  function drop(id: string) {
    const found = batches.get(id);
    if (!found) return;
    batches.delete(id);
    bytes -= found.bytes;
  }
  function expire() {
    const now = Date.now();
    for (const [id, batch] of batches) if (batch.expires <= now) drop(id);
    for (const [session, budget] of buildLimits) if (budget.until <= now) buildLimits.delete(session);
  }

  function chargeBuild(session: string) {
    const now = Date.now();
    const budget = buildLimits.get(session) ?? { count: 0, until: now + 60_000 };
    if (budget.count >= BUILDS_PER_MINUTE) throw throttled(budget.until, now);
    budget.count++;
    buildLimits.set(session, budget);
  }

  function cache(batch: Batch) {
    const now = Date.now();
    const evictions = new Set<string>();
    function fit(match: (other: Batch) => boolean, maxStates: number, maxBytes: number) {
      const pool = [...batches].filter(([id, other]) => !evictions.has(id) && match(other));
      let count = pool.length;
      let total = pool.reduce((sum, [, other]) => sum + other.bytes, 0);
      for (const [id, other] of pool) {
        if (count < maxStates && total + batch.bytes <= maxBytes) break;
        if (other.pending) continue;
        evictions.add(id);
        count--;
        total -= other.bytes;
      }
      if (count >= maxStates || total + batch.bytes > maxBytes) {
        const firstExpiry = Math.min(now + ACTIVE_TTL, ...pool.filter(([, other]) => other.pending).map(([, other]) => other.expires));
        throw throttled(firstExpiry, now);
      }
    }
    fit((other) => other.session === batch.session, DEVICE_STATES, DEVICE_BYTES);
    fit((other) => other.account === batch.account, ACCOUNT_STATES, ACCOUNT_BYTES);
    if (batches.size >= PROCESS_STATES || bytes + batch.bytes > PROCESS_BYTES) fit(() => true, PROCESS_STATES, PROCESS_BYTES);
    for (const id of evictions) drop(id);
    const id = options.batchId?.() ?? randomBytes(16).toString("base64url");
    batches.set(id, batch);
    bytes += batch.bytes;
    return id;
  }

  function revisionStamp(
    tx: DbLike,
    userId: string,
    selection: DatabaseSelection,
    { role, rights }: Pick<SelectionAccess, "role" | "rights">,
    permissions: Checkpoint["permissions"],
    position: ReturnType<typeof versions.position>,
  ): Revisions {
    const sections = selection.rowId ? [] : openSections(tx, userId, selection.databaseId);
    return {
      source: versions.version(selection.databaseId),
      dependencies: Object.fromEntries(permissions.flatMap(([id, allowed]) => (allowed ? [[id, versions.version(id)]] : []))),
      people: position.people,
      plugins: position.plugins,
      ...(selection.rowId && { layout: createHash("sha256").update(JSON.stringify(selectionLayout(tx, userId, selection, role))).digest("base64url") }),
      ...(sections.length && { sections: sections.join() }),
      ...(rights && { rights: rights.grants }),
    };
  }

  // Normally the applied index covers the unchanged rows in a sparse batch.
  // Preserve those parents if a competing read supersedes that index, so the
  // old pending cursor still checks access before returning its reset.
  function preservePendingParents(key: [string, string], selected: Batch, applied?: string) {
    for (const batch of batches.values()) {
      const pending = batch.pending;
      if (batch === selected || !pending?.sparse || pending.expectedHead !== applied || batch.session !== key[0] || batch.selection !== key[1]) continue;
      const removed = new Set(pending.removed);
      const parents = new Set((JSON.parse(pending.rowParents) as [string, string][]).map((pair) => JSON.stringify(pair)));
      for (const { key: frameKey, rowId, parentId } of index.parents(key)) {
        if (!removed.has(frameKey)) parents.add(JSON.stringify([rowId, parentId]));
      }
      pending.rowParents = `[${[...parents].join(",")}]`;
      pending.sparse = undefined;
    }
  }

  function build(
    tx: DbLike,
    principal: MobilePrincipal,
    selection: DatabaseSelection,
    scope: SelectionAccess,
    generation: string,
    position: ReturnType<typeof versions.position>,
    now: number,
    mode: Mode,
    key: [string, string],
    previous?: { id: string; checkpoint: Checkpoint },
  ): Batch {
    if (!startedOver()) chargeBuild(principal.sessionId);
    const head = index.details(key);
    const expectedHead = head?.cursor;
    const candidate =
      previous &&
      expectedHead === previous.id &&
      previous.checkpoint.evaluatorRevision === DATABASE_EVALUATOR_REVISION &&
      head?.frames === previous.checkpoint.frameCount
        ? previous.checkpoint
        : undefined;
    const journalAt = journal.high();

    function compare(projection: Projection, before: Map<string, IndexedFrame>, full: boolean, baseline?: ReturnType<typeof projectDelta>) {
      const rowParents: [string, string][] = [];
      const upserts: PageOperation[] = [];
      const changed: IndexedFrame[] = [];
      const removed = baseline ? baseline.removed : [];
      let snapshotBytes = baseline?.delta.wireBytes ?? 0;
      let parentBytes = baseline?.delta.parentBytes ?? 0;
      let indexBytes = 0;
      let added = 0;
      for (const id of removed) {
        const old = before.get(id)!;
        snapshotBytes -= frameDelta(old)!.bytes;
        if (old.rowId && old.parentId) parentBytes -= byteLength([old.rowId, old.parentId]) + 1;
      }
      for (const frame of projection.frames) {
        const rowId = frame.type === "row" ? frame.row.id : frame.type === "relatedRow" ? frame.raw.id : null;
        const parentId = frame.type === "row" ? selection.databaseId : frame.type === "relatedRow" ? frame.databaseId : null;
        if (rowId && parentId) rowParents.push([rowId, parentId]);
        const frameKey = mobileDatabaseFrameKey(frame);
        const change = { op: "upsert", key: frameKey, frame } as const;
        const json = JSON.stringify(change);
        const size = Buffer.byteLength(json) + 1;
        const old = before.get(frameKey);
        snapshotBytes += size - (baseline && old ? frameDelta(old)!.bytes : 0);
        if (size >= PAGE_BYTES || (!baseline && snapshotBytes > MAX_BYTES)) tooLarge();
        const anchored = rowId && frame.type === "row" ? projection.digestValues.get(rowId) : undefined;
        const digest = frameDigest(anchored && frame.type === "row" ? JSON.stringify({ ...change, frame: { ...frame, computed: anchored } }) : json);
        const differs = !old?.digest.equals(digest);
        if (differs) upserts.push({ change, size });
        if (!old) added++;
        if (rowId && parentId && (!baseline || !old)) parentBytes += byteLength([rowId, parentId]) + 1;
        const details =
          frame.type === "row"
            ? projection.sourceDetails.get(frame.row.id)
            : frame.type === "relatedRow"
              ? projection.relatedDetails.get(frame.raw.id)
              : frame.type === "person"
                ? projection.personDetails.get(frame.id)
                : undefined;
        const { after = null, ...deltaDetails } = details ?? {};
        const delta = JSON.stringify({ bytes: size, ...deltaDetails } satisfies FrameDelta);
        if (differs || old?.delta !== delta || old.after !== after) {
          changed.push({ key: frameKey, digest, rowId, parentId, delta, after });
          indexBytes += Buffer.byteLength(frameKey) + digest.length + Buffer.byteLength(rowId ?? "") + Buffer.byteLength(parentId ?? "");
        }
        before.delete(frameKey);
      }
      if (!baseline) removed.push(...before.keys());
      const operations = [
        ...removed.map((key) => {
          const change = { op: "remove", key } as const;
          return { change, size: byteLength(change) + 1 };
        }),
        ...upserts,
      ];
      const operationBytes = operations.reduce((sum, { size }) => sum + size, 0);
      if (operationBytes > MAX_BYTES) tooLarge();
      const visibleDependencies = baseline?.delta.visibleDependencies ?? [
        ...new Set(projection.frames.flatMap((f) => (f.type === "relatedRow" || f.type === "relatedSchema" ? [f.databaseId] : []))),
      ];
      const delta = baseline
        ? { ...baseline.delta, journal: journalAt, wireBytes: snapshotBytes, parentBytes }
        : canSlice(selection, { ...projection, scope: scopeOf(scope) }) && projection.bounded && !projection.tiedOrder
          ? {
              journal: journalAt,
              inputBytes: projection.inputBytes,
              relationValues: projection.relationValues,
              personRefs: projection.personRefs,
              conditionPeople: projection.conditionPeople,
              wireBytes: snapshotBytes,
              sourceCount: projection.sourceDetails.size,
              parentBytes,
              relatedSchemas: projection.relatedSchemas,
              visibleDependencies,
            }
          : undefined;
      const frameCount = baseline ? candidate!.frameCount + added - removed.length : projection.frames.length;
      return { changed, operations, removed, operationBytes, indexBytes, rowParents, visibleDependencies, frameCount, delta, snapshotBytes, full, parentBytes };
    }

    const details = head?.delta && (JSON.parse(head.delta) as DeltaHead);
    const slice =
      !options.fullProjection &&
      details &&
      candidate?.journal === details.journal &&
      canSlice(selection, candidate) &&
      candidate.revisions.people === position.people &&
      candidate.revisions.plugins === position.plugins &&
      candidate.revisions.rights === scope.rights?.grants
        ? projectDelta(tx, principal.user.id, selection, scope, key, details, Object.keys(candidate.revisions.dependencies), now, candidate.digestAt)
        : undefined;
    let projection: Projection | undefined = slice?.projection;
    let compared: ReturnType<typeof compare> | undefined;
    if (slice) {
      try {
        compared = compare(slice.projection, slice.before, false, slice);
        if (compared.snapshotBytes > MAX_BYTES) compared = undefined;
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode !== 413) throw error;
      }
    }
    const sparse = !!compared;
    const savedFrames = !compared && candidate ? index.frames(key) : undefined;
    const baseline = candidate && (compared || savedFrames?.length === candidate.frameCount) ? candidate : undefined;
    if (!compared) {
      projection = projectDatabase(tx, principal.user.id, selection, scope, now, baseline?.digestAt ?? now);
      compared = compare(projection, new Map(baseline ? savedFrames!.map((entry) => [entry.key, entry]) : []), !baseline);
    }
    const { permissions, projects, locale, timeZone, evaluatedAt } = projection!;
    // A slice asks about its own rows only.
    if (sparse) for (const id of baseline?.projects ?? []) projects.add(id);
    // Nor does it read what its rows don't link to: those databases stay watched, and in the order that revisions are compared in.
    const watched = sparse ? new Map([...baseline!.permissions, ...permissions]) : permissions;
    const { changed, operations, removed, operationBytes, indexBytes, rowParents, visibleDependencies, frameCount, delta, full, parentBytes } = compared;
    const digestAt = baseline?.digestAt ?? now;
    const recorded = [...watched];
    const revisions = revisionStamp(tx, principal.user.id, selection, scope, recorded, position);
    const checkpoint: Checkpoint = {
      locale,
      timeZone,
      evaluatedAt,
      format: FORMAT,
      evaluatorRevision: DATABASE_EVALUATOR_REVISION,
      digestAt,
      mode,
      scope: scopeOf(scope),
      // A device orders its copies of the same rows by this number. Without operations nothing is sent, and it stays.
      watermark: previous && !operations.length ? previous.checkpoint.watermark : { incarnation: generation, seq: versions.nextCopy(principal.user.id) },
      seq: position.seq,
      count: operations.length,
      frameCount,
      permissions: recorded,
      ...(projects.size && { projects: [...projects] }),
      revisions,
      journal: journalAt,
    };
    const checkpointBytes = byteLength(checkpoint);
    if (checkpointBytes > CHECKPOINT_BYTES) tooLarge();
    const parents = JSON.stringify(rowParents);
    return {
      checkpoint,
      originalRevisions: revisions,
      account: principal.user.id,
      session: principal.sessionId,
      selection: key[1],
      from: previous?.id,
      startedAt: Date.now(),
      expires: Date.now() + ACTIVE_TTL,
      bytes: operationBytes + indexBytes + Math.max(2, parentBytes + 1) + checkpointBytes + byteLength(visibleDependencies) + (delta ? byteLength(delta) : 0),
      visibleDependencies,
      pending: { operations, rowParents: parents, changed, removed, expectedHead, full, delta, ...(sparse ? { sparse: true } : {}) },
      replace: previous && full ? true : undefined,
    };
  }

  function read(
    authorize: (tx: DbLike) => MobilePrincipal,
    selection: DatabaseSelection,
    mode: Mode,
    limit: number,
    cursor?: MobileDatabaseCursor,
    { pendingCommands, provesProperties }: { pendingCommands?: string[]; provesProperties?: boolean } = {},
  ): MobileDatabasePage {
    return db.transaction((tx) => {
      const principal = authorize(tx);
      // The time of the values. How long a batch is kept counts from when it is ready: a read can take a while.
      const now = turnNow();
      expire();
      const catalog = versions.clock();
      const generation = catalog.incarnation;
      const position = versions.position();
      const selectionKey = createHash("sha256").update(JSON.stringify(selection)).digest("base64url");
      const key: [string, string] = [principal.sessionId, selectionKey];
      const codec = catalogCursors(JSON.stringify([secret, "database", selection]));
      function withReceipts(page: MobileDatabasePage, seq: string) {
        if (!pendingCommands || page.more) return page;
        const { user, sessionId } = principal;
        return { ...page, settledCommands: settledDatabaseCommands(tx, selection, user.id, sessionId, generation, seq, [...new Set(pendingCommands)]) };
      }
      function currentProofs({ revisions }: Checkpoint) {
        if (selection.rowId || selection.owner) return;
        // A change after these frames were read would make the proofs newer than what the device shows. The next pull brings both.
        if (versions.version(selection.databaseId) !== revisions.source) return;
        const actor = { userId: principal.user.id, sessionId: principal.sessionId, incarnation: generation };
        return propertyRevisions({ tx, actor, revisions: createRevisions(actor, secret) }, selection.databaseId);
      }
      function finish(page: MobileDatabasePage, checkpoint: Checkpoint, changed?: Proofs, seq = readAt(checkpoint)) {
        const final = withReceipts(page, seq);
        if (page.more) return final;
        const proofs = (provesProperties && currentProofs(checkpoint)) || changed;
        return proofs ? { ...final, propertyRevisions: proofs } : final;
      }
      let batch: Batch | undefined;
      let checkpoint: Checkpoint | undefined;
      let id: string | undefined;
      let after = 0;
      if (cursor) {
        const signed = codec.read(principal, { ...cursor, stream: "catalog" });
        if (!signed || !("batchId" in signed)) throw invalid();
        if (cursor.generation !== generation) throw reset("generation_changed", generation);
        id = signed.batchId;
        after = signed.after - 1;
        batch = batches.get(id);
        checkpoint = batch?.checkpoint;
        if (!checkpoint && mode === "changes") {
          const saved = checkpoints.read(id, principal.sessionId, now);
          if (saved) {
            const recorded = JSON.parse(saved) as Checkpoint;
            if (recorded.format !== FORMAT || after !== recorded.count) throw reset("projection_unavailable", generation);
            checkpoint = recorded;
          }
        }
        if (!checkpoint) throw reset("projection_unavailable", generation);
        if (after > checkpoint.count) throw invalid();
        if (BigInt(readAt(checkpoint)) > BigInt(position.seq)) throw reset("cursor_ahead", generation);
      }

      let scope: SelectionAccess;
      try {
        scope = selectionAccess(tx, principal.user.id, selection);
      } catch (error) {
        if (checkpoint && accessFailure(error)) throw reset("grants_changed", generation);
        throw error;
      }
      const canRead = canReadAs(tx, principal.user.id);
      // Of a database read in part, the moved row itself may be hidden: a new copy tells.
      function checkMoves(moved: { parentId: string | null }[]) {
        if (moved.length > MAX_DATABASES || moved.some(({ parentId }) => !parentId || canRead.grants(parentId) !== true)) throw reset("grants_changed", generation);
      }
      // The rows of a batch, where a row can be hidden while its database stays readable in part.
      function checkRows({ permissions }: Checkpoint, rowsOf: () => [rowId: string, parentId: string][]) {
        const partly = new Set(permissions.flatMap(([id, grants]) => (typeof grants === "string" ? [id] : [])));
        if (scope.part) partly.add(selection.databaseId);
        if (partly.size && rowsOf().some(([rowId, parentId]) => partly.has(parentId) && !canRead.row(parentId, rowId))) throw reset("grants_changed", generation);
      }

      function validate(saved: Checkpoint, cached?: Batch, applied?: string) {
        const { role, canEditViews, grants } = scopeOf(scope);
        if (role !== saved.scope.role || canEditViews !== saved.scope.canEditViews || grants !== saved.scope.grants) throw reset("grants_changed", generation);
        for (const [id, grants] of saved.permissions) if (canRead.grants(id) !== grants) throw reset("grants_changed", generation);
        if (saved.projects?.some((id) => !canRead.page(id))) throw reset("grants_changed", generation);
        const live = revisionStamp(tx, principal.user.id, selection, scope, saved.permissions, position);
        const old = cached?.pending ? cached.originalRevisions : saved.revisions;
        if (live.source !== old.source || JSON.stringify(live.dependencies) !== JSON.stringify(old.dependencies)) {
          if (cached?.pending) {
            checkMoves(movedRows.all(cached.pending.rowParents));
            const { rowParents } = cached.pending;
            checkRows(saved, () => JSON.parse(rowParents));
          }
          if (applied && index.head(key) === applied) {
            const events =
              !options.fullProjection &&
              !cached?.pending &&
              journal.since(saved.journal, [...new Set([selection.databaseId, ...Object.keys(old.dependencies)])]);
            checkMoves(
              index.moved(
                key,
                events && events.length && events.every((event) => event.rowId !== null) ? eventFrameKeys(selection.databaseId, events) : undefined,
              ),
            );
          }
        }
        if (cached) cached.expires = cached.pending ? Math.min(Date.now() + ACTIVE_TTL, cached.startedAt + ACTIVE_MAX_AGE) : Date.now() + RETRY_TTL;
        return live;
      }

      /**
       * Whether all that changed since are rows this reader can't see, and that the device doesn't have. An app asks every
       * few seconds: neither the time an answer takes nor the budget of builds may tell that something hidden changed.
       */
      function onlyUnseen(saved: Checkpoint, live: Revisions) {
        // Whoever gets changes by the slice reads all of these databases.
        if (canSlice(selection, saved)) return false;
        if (saved.evaluatorRevision !== DATABASE_EVALUATOR_REVISION || saved.locale !== currentLocale()) return false;
        if (saved.timeZone !== new Intl.DateTimeFormat().resolvedOptions().timeZone) return false;
        const { people, plugins, layout, sections, rights, dependencies } = saved.revisions;
        if (live.people !== people || live.plugins !== plugins || live.layout !== layout || live.sections !== sections || live.rights !== rights) return false;
        const databases = [...new Set([selection.databaseId, ...Object.keys(dependencies)])];
        const events = journal.since(saved.journal, databases);
        if (!events?.length || events.some(({ databaseId, rowId }) => rowId === null || canRead.row(databaseId, rowId))) return false;
        // Then the owner of the space is told of the option, to tidy up.
        if (namesGone.get(JSON.stringify(events.map(({ rowId }) => rowId)), JSON.stringify(databases))) return false;
        return !index.some(key, eventFrameKeys(selection.databaseId, events)).length;
      }

      if (checkpoint) {
        const live = validate(checkpoint, batch, batch?.pending ? batch.from : id);
        const complete = after === checkpoint.count;
        if (mode === "projection" ? checkpoint.mode !== mode || complete : checkpoint.mode === "projection" && !complete) throw invalid();
        if (mode === "changes" && complete) {
          const applied = id!;
          const matching = [...batches].find(
            ([candidateId, candidate]) =>
              candidate.session === principal.sessionId &&
              candidate.selection === selectionKey &&
              candidate.from === applied &&
              (candidate.pending || (candidate.last?.offset === 0 && index.head(key) === candidateId)),
          );
          if (matching) {
            [id, batch] = matching;
            validate(batch.checkpoint, batch, batch.pending ? applied : id);
          } else {
            const indexed = index.head(key) === applied;
            if (indexed) {
              index.touch(key, now);
              checkpoints.renew(applied, principal.sessionId, now);
            }
            if (
              indexed &&
              checkpoint.evaluatorRevision === DATABASE_EVALUATOR_REVISION &&
              checkpoint.journal !== undefined &&
              JSON.stringify(live) === JSON.stringify(checkpoint.revisions) &&
              checkpoint.locale === currentLocale() &&
              checkpoint.timeZone === new Intl.DateTimeFormat().resolvedOptions().timeZone
            )
              return finish(replyPage(checkpoint, cursor!), checkpoint, undefined, position.seq);
            if (indexed && onlyUnseen(checkpoint, live)) {
              // Noted like an empty build: the next answer doesn't look at the same changes again.
              const advanced = { ...checkpoint, revisions: live, journal: journal.high() };
              index.advance(key, applied, undefined, []);
              checkpoints.update(applied, principal.sessionId, JSON.stringify(advanced));
              if (batch) batch.checkpoint = advanced;
              return finish(replyPage(advanced, cursor!), advanced, undefined, position.seq);
            }
            const built = build(tx, principal, selection, scope, generation, position, now, mode, key, { checkpoint, id: applied });
            observeMobileWatermark(db, catalog);
            if (!built.checkpoint.count) {
              // Wire frames stayed equal. Advance the head, including any metadata-only changes, without publishing a new cursor.
              const { locale, timeZone, revisions, journal, projects } = built.checkpoint;
              const pending = built.pending!;
              index.advance(key, applied, pending.delta, pending.changed);
              // The cursor stays, and with it the record of what the device has: this reply can get lost.
              const advanced = { ...checkpoint, locale, timeZone, revisions, journal, projects };
              const proofs = currentProofs(advanced);
              checkpoints.update(applied, principal.sessionId, JSON.stringify(advanced));
              if (batch) batch.checkpoint = advanced;
              return finish(replyPage(advanced, cursor!), advanced, proofs && changedProofs(proofs, checkpoint.proofs).changed, position.seq);
            }
            if (!built.replace) built.checkpoint.proofs = checkpoint.proofs;
            id = cache(built);
            batch = built;
          }
          after = 0;
        }
      } else {
        batch = build(tx, principal, selection, scope, generation, position, now, mode, key);
        observeMobileWatermark(db, catalog);
        id = cache(batch);
      }

      const selected = batch!;
      const pending = selected.pending;
      let changes: MobileDatabaseChange[];
      if (pending) {
        if (index.head(key) !== pending.expectedHead) throw reset("projection_unavailable", generation);
        const offset = after;
        changes = [];
        let pageBytes = 0;
        while (after < pending.operations.length && changes.length < limit) {
          const { change, size } = pending.operations[after]!;
          if (pageBytes + size >= PAGE_BYTES && changes.length) break;
          pageBytes += size;
          changes.push(change);
          after++;
        }
        if (after === selected.checkpoint.count) {
          const proofs = currentProofs(selected.checkpoint);
          if (proofs) {
            const { digests, changed } = changedProofs(proofs, selected.checkpoint.proofs);
            selected.checkpoint.proofs = digests;
            selected.proofs = changed;
          }
          const payload = JSON.stringify(selected.checkpoint);
          checkpoints.save(id!, principal.sessionId, now, payload);
          preservePendingParents(key, selected, pending.expectedHead);
          index.commit(
            key,
            id!,
            principal.user.id,
            selection.databaseId,
            now,
            selected.checkpoint.frameCount,
            pending.full,
            pending.removed,
            pending.changed,
            pending.delta,
          );
          checkpoints.trim(principal.sessionId);
          selected.pending = undefined;
          selected.last = { offset, changes };
          bytes -= selected.bytes;
          selected.bytes = pageBytes + Buffer.byteLength(payload) + byteLength(selected.visibleDependencies) + byteLength(selected.proofs ?? null);
          bytes += selected.bytes;
          selected.expires = Date.now() + RETRY_TTL;
        }
      } else {
        if (selected.last?.offset !== after || index.head(key) !== id) throw reset("projection_unavailable", generation);
        // The last part, once more: it is applied already, and a row in it can have been hidden since.
        checkRows(selected.checkpoint, () => index.parents(key).map(({ rowId, parentId }) => [rowId, parentId]));
        changes = selected.last.changes;
        after = selected.checkpoint.count;
      }
      const next = codec.issue(principal, generation, { batchId: id!, after: after + 1 });
      return finish(
        {
          ...replyPage(selected.checkpoint, { ...next, stream: "database" }, changes),
          ...(selected.replace ? { replace: true } : {}),
          // Not of one read in part: the change can be in a row they can't read. One in a row they have comes with the next changes.
          staleDependencies: selected.visibleDependencies.filter(
            (id) => versions.version(id) !== selected.originalRevisions.dependencies[id] && canRead.grants(id) === true,
          ),
          more: after < selected.checkpoint.count,
        },
        selected.checkpoint,
        selected.proofs,
      );
    });
  }
  return {
    read,
    expire() {
      expire();
      index.expire(Date.now());
      checkpoints.expire(Date.now());
    },
  };
}
