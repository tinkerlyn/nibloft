import type { PageFrame, SpaceFrame } from "../sync/types";

export const recentWindow = 30 * 24 * 60 * 60 * 1000;
const mib = 1024 * 1024;
export const defaultBudget = (freeBytes: number) => Math.min(2048 * mib, Math.max(0, Math.floor(freeBytes / 10)));
export const freeSpaceFloor = 1024 ** 3;
export const noRetry = Number.MAX_SAFE_INTEGER;
export const refreshAfter = 5 * 60_000;
export type Selection = { kind: "space" | "page"; id: string };
export type ReaderMode = "view" | "load" | "auto";

export type Settings = { budget: number | null };
export type Reason =
  "storage" | "free_space" | "budget" | "unsent" | "object_unavailable" | "dependency_unavailable" | "body_unavailable" | "integrity" | "network";
export type Pause = "account" | "offline" | "free_space" | "budget";
export type Readiness =
  | { status: "not_downloaded" | "ready" | "stale" }
  | { status: "queued"; paused?: Pause }
  | { status: "downloading"; bytes: number; total: number }
  | { status: "incomplete"; reason: Reason };

export type DownloadFrame = Pick<PageFrame, "id" | "kind" | "pageType" | "title" | "workspaceId" | "editVersion"> & {
  role?: PageFrame["role"];
  parentId?: string | null;
  /** A database of which somebody has some projects or items only. */
  partial?: true;
  /** Projection-only rows do not expand space pins just because of a visit. */
  retentionOnly?: number;
};
export type BodyKind = "document" | "file" | "database" | "notebook" | "whiteboard" | "unsupported";
export const bodyKind = (page: DownloadFrame): BodyKind => {
  if (page.kind === "database") return "database";
  const kind = page.pageType ?? "document";
  return kind === "document" || kind === "file" || kind === "notebook" || kind === "whiteboard" ? kind : "unsupported";
};

export type Visit = { at: number; removed: boolean; budgetEvicted?: boolean };
export type DownloadAsset = {
  id: string;
  hash: string | null;
  size: number;
  stage: string | null;
  stagedBytes: number;
  grantPending: boolean;
  verified: boolean;
  attempts: number;
  retryAt: number;
  reason: Reason | null;
};
export type DownloadPage = {
  id: string;
  cached: boolean;
  kind: BodyKind;
  generation: string;
  version: string | null;
  wantedVersion: string | null;
  bodyPresent: boolean;
  bodyBytes: number;
  bodyEstimate: number;
  dependencies: string[];
  requiredAssets: string[];
  /** A full File needs the original named by the current annotation snapshot. */
  fileIdentityMatches?: boolean;
  manifest: boolean;
  checkedAt: number | null;
  completedAt: number | null;
  copyPending: boolean;
  manifestDue: boolean;
  checkAttempts: number;
  checkRetryAt: number;
  manifestAttempts: number;
  manifestRetryAt: number;
  manifestReason: Reason | null;
  missingAdapter: boolean;
  missingPdf?: boolean;
  attempts: number;
  retryAt: number;
  reason: Reason | null;
  assets: DownloadAsset[];
  properties?: { checkedAt: number | null; attempts: number; retryAt: number; reason: Reason | null; estimate: number };
};

export type DatabaseRows = { ids: string[]; partial: boolean; version?: string };
export const sourceVersion = (position: string) => "source:" + position;
function sourceChanged(page: DownloadPage, rows?: DatabaseRows) {
  return page.kind === "database" && page.version?.startsWith("source:") && page.version !== rows?.version;
}
export function matchesPdf(
  page: Pick<DownloadPage, "kind" | "version" | "requiredAssets" | "missingPdf">,
  assets: readonly Pick<DownloadAsset, "id" | "hash">[],
) {
  if (page.kind !== "file" || !page.version?.startsWith("pdf:")) return true;
  const digest = page.version.slice(4, 68);
  return !page.missingPdf && assets.some(({ id, hash }) => id === page.requiredAssets[0] && hash === digest);
}

export type PlanningInput = {
  /** Complete published source projections for explicitly selected databases. */
  databaseRows?: ReadonlyMap<string, DatabaseRows>;
  databaseBytes?: ReadonlyMap<string, number>;
  rowProperties?: ReadonlySet<string>;
  parentRowProperties?: ReadonlySet<string>;
  missingRowFiles?: ReadonlySet<string>;
  rowProjectionBytes?: ReadonlyMap<string, number>;
  ownedRowProjections?: ReadonlySet<string>;
  acquireRowProperties?: boolean;
  retainedRows?: ReadonlySet<string>;
  restrictedSurfaces?: ReadonlySet<string>;
  now: number;
  catalog: ReadonlyMap<string, DownloadFrame>;
  pins: readonly Selection[];
  visits: ReadonlyMap<string, Visit>;
  stored: ReadonlyMap<string, DownloadPage>;
  dirty: ReadonlySet<string>;
  readers?: ReadonlyMap<string, ReaderMode>;
  /** Full body capabilities, excluding the original-only File fallback. */
  supportedBodies?: ReadonlySet<BodyKind>;
  generation: string;
  dormantExpiry?: number;
};
export type FetchJob =
  | { kind: "body"; page: DownloadFrame; kindOfBody: BodyKind; refresh?: boolean }
  | { kind: "properties"; page: DownloadFrame; databaseId: string }
  | { kind: "manifest"; page: DownloadFrame }
  | { kind: "asset"; page: DownloadFrame; asset: DownloadAsset };

// A body inherited from a database is not a request to refresh an individual
// row selector, a linked placement, or another database.
export function pinRoots({ catalog, pins }: Pick<PlanningInput, "catalog" | "pins">) {
  const pages = new Set(pins.filter(({ kind }) => kind === "page").map(({ id }) => id));
  const spaces = new Set(pins.filter(({ kind }) => kind === "space").map(({ id }) => id));
  const roots = new Set<string>();
  const inherited = new Set<string>();
  for (const { id, workspaceId, retentionOnly } of catalog.values()) {
    if (!retentionOnly && spaces.has(workspaceId)) inherited.add(id);
    if (pages.has(id) || inherited.has(id)) roots.add(id);
  }
  return { roots, inherited };
}

export function planDownloads({
  catalog,
  pins,
  visits,
  stored,
  dirty,
  now,
  readers = new Map(),
  generation,
  dormantExpiry,
  databaseRows,
  retainedRows,
  restrictedSurfaces,
  supportedBodies,
  acquireRowProperties,
  rowProperties,
  parentRowProperties,
  ownedRowProjections,
}: PlanningInput) {
  const { roots, inherited } = pinRoots({ catalog, pins });
  const pinned = new Set(roots);
  for (const id of roots) {
    if (catalog.get(id)?.kind !== "database") continue;
    for (const row of databaseRows?.get(id)?.ids ?? []) {
      if (!catalog.has(row)) continue;
      inherited.add(row);
      pinned.add(row);
    }
  }
  const selected = new Set(pinned);
  for (const [id, mode] of readers) if (mode !== "view" && catalog.has(id)) selected.add(id);
  let next = dormantExpiry ?? Infinity;

  const required = new Set<string>();
  const follow = (pages: Set<string>) => {
    const queue = [...pages];
    for (const id of queue) {
      const state = stored.get(id);
      if (state?.generation !== generation || state.kind !== bodyKind(catalog.get(id)!)) continue;
      for (const source of state.dependencies) {
        if (!catalog.has(source)) continue;
        required.add(source);
        if (!pages.has(source)) {
          pages.add(source);
          queue.push(source);
        }
      }
    }
  };
  // A mounted pane keeps its readable copy or selects the missing body.
  // Reader leases are scoped to this queue and never persist.
  const viewing = [...readers.keys()].filter((id) => {
    const page = stored.get(id);
    return readers.get(id) !== "view" || (page?.version && (page.kind !== "file" || page.assets.some((asset) => asset.verified)));
  });
  const protectedPages = new Set([...pinned, ...dirty, ...viewing].filter((id) => catalog.has(id)));
  for (const id of retainedRows ?? []) {
    const frame = catalog.get(id);
    const page = stored.get(id);
    if (!frame || !page?.version || page.generation !== generation || page.kind !== bodyKind(frame)) continue;
    protectedPages.add(id);
    inherited.add(id);
  }
  follow(protectedPages);
  follow(pinned);
  follow(selected);
  const remove = [...stored.values()]
    .filter((entry) => !catalog.has(entry.id) || (!entry.cached && !protectedPages.has(entry.id)))
    .sort((a, b) => (visits.get(a.id)?.at ?? 0) - (visits.get(b.id)?.at ?? 0));
  // A reader, edit or upgrade cache can retain verified content after a
  // move. Only an active selection needs resumable download stages. Page
  // removal already queues its own stages for ownership-checked cleanup.
  const abandonedStages: string[] = [];
  for (const page of stored.values()) {
    if (selected.has(page.id) || (!page.cached && !protectedPages.has(page.id))) continue;
    for (const asset of page.assets) if (asset.stage && !asset.verified) abandonedStages.push(asset.stage);
  }
  const fetch: FetchJob[] = [];
  for (const id of selected) {
    const page = catalog.get(id)!;
    const kindOfBody = bodyKind(page);
    // A linked document, reader or row must never widen its own grant.
    if ((kindOfBody === "database" && !roots.has(id)) || restrictedSurfaces?.has(id)) continue;
    const state = stored.get(id);
    if (!state || state.generation !== generation || state.kind !== kindOfBody) {
      fetch.push({ kind: "body", page, kindOfBody });
      continue;
    }
    const supported = supportedBodies?.has(kindOfBody);
    const wrongPdf = state.missingPdf || (state.manifest && !state.manifestDue && !matchesPdf(state, state.assets));
    const bodyMissing =
      (supported && sourceChanged(state, databaseRows?.get(id))) ||
      state.version === null ||
      state.wantedVersion !== null ||
      (supported && kindOfBody === "file" && (state.version === "file" || wrongPdf));
    if (bodyMissing && (state.retryAt <= now || (supported && state.missingAdapter))) {
      fetch.push({ kind: "body", page, kindOfBody });
      continue;
    }
    if (bodyMissing) {
      next = Math.min(next, state.retryAt);
      if (supported && kindOfBody === "database") continue;
      if (kindOfBody === "file" && supported) continue;
      if (supported && kindOfBody !== "document" && state.reason === "body_unavailable") continue;
    }
    // No change feed for extension bodies. Never turn a temporary Load into
    // periodic work, or re-fetch a body while its manifest is backing off.
    else if (supported && kindOfBody !== "document" && pinned.has(id) && state.manifest && !state.manifestDue) {
      const due = state.reason ? state.retryAt : (state.checkedAt ?? 0) + refreshAfter;
      if (due <= now) {
        fetch.push({ kind: "body", page, kindOfBody, refresh: true });
        continue;
      }
      next = Math.min(next, due);
    }
    if (!state.manifest || state.manifestDue) {
      if (state.manifestRetryAt <= now) fetch.push({ kind: "manifest", page });
      else next = Math.min(next, state.manifestRetryAt);
      continue;
    }
    for (const asset of state.assets) {
      if (asset.verified || !asset.hash || asset.grantPending) continue;
      if (asset.retryAt <= now) fetch.push({ kind: "asset", page, asset });
      else next = Math.min(next, asset.retryAt);
    }
  }
  const individual = new Set(pins.flatMap(({ kind, id }) => (kind === "page" ? [id] : [])));
  const pendingProperties = new Set<string>();
  if (acquireRowProperties) {
    const queuedSources = new Set(fetch.flatMap((job) => (job.kind === "body" && job.page.kind === "database" ? [job.page.id] : [])));
    for (const id of individual) {
      const page = catalog.get(id);
      const state = stored.get(id);
      const parent = page?.parentId;
      const source = parent ? catalog.get(parent) : undefined;
      if (
        page?.kind !== "row" ||
        !state ||
        state.generation !== generation ||
        state.kind !== bodyKind(page) ||
        !parent ||
        source?.kind !== "database" ||
        source.workspaceId !== page.workspaceId ||
        (roots.has(parent) && parentRowProperties?.has(id))
      )
        continue;
      // Reuse cached source coverage immediately. Only a pinned source
      // keeps that coverage current, so an individual pin has its own deadline.
      if (queuedSources.has(parent)) continue;
      const due =
        !rowProperties?.has(id) || state.properties?.reason
          ? (state.properties?.retryAt ?? 0)
          : (state.properties?.checkedAt ?? state.checkedAt ?? Infinity) + refreshAfter;
      if (due <= now) {
        pendingProperties.add(id);
        fetch.push({ kind: "properties", page, databaseId: parent });
      } else next = Math.min(next, due);
    }
  }
  const removeRowProjections = [...(ownedRowProjections ?? [])].filter((id) => !protectedPages.has(id) && !dirty.has(id));
  return {
    roots,
    selected,
    individual,
    removeRowProjections,
    inherited,
    required,
    protectedPages,
    pinned,
    remove,
    abandonedStages,
    fetch: fetch.filter((job) => job.kind !== "manifest" || !pendingProperties.has(job.page.id)),
    next,
  };
}

// A readable Document may still be awaiting its replacement manifest.
// Keep the presentation verdict separate from the reader/transfer lifecycle.
export type LocalCopy = {
  readiness: Readiness;
  outdated: boolean;
  updatedAt: number | null;
  used: number;
  originals?: ReadonlyMap<string, number>;
};
export type PageDownload = {
  copy: LocalCopy;
  readiness: Readiness;
  used: number;
  total: number;
  canRemove: boolean;
  selected: boolean;
  /** Retention reasons for this authorized copy, independent of direct pins. */
  dependency: boolean;
  reader?: ReaderMode;
  protectedWork: boolean;
  cached: boolean;
};
export type Totals = { used: number; total: number; ready: number; pages: number };
export type DownloadView = {
  supportedBodies: ReadonlySet<BodyKind>;
  pages: ReadonlyMap<string, PageDownload>;
  spaces: ReadonlyMap<string, Totals>;
  account: Totals;
  pins: readonly Selection[];
  catalog: ReadonlyMap<string, DownloadFrame>;
  catalogSpaces: ReadonlyMap<string, SpaceFrame>;
  settings: Settings;
  budget: number;
  pinnedBytes: number;
  paused?: Pause;
  error?: Reason;
};
type Active = { pageId: string; assetId?: string; bytes: number };
export const emptyTotals: Totals = { used: 0, total: 0, ready: 0, pages: 0 };
export const emptyView: DownloadView = {
  supportedBodies: new Set(),
  pages: new Map(),
  spaces: new Map(),
  account: emptyTotals,
  pins: [],
  catalog: new Map(),
  catalogSpaces: new Map(),
  settings: { budget: null },
  budget: 0,
  pinnedBytes: 0,
};
export const notDownloaded: Readiness = { status: "not_downloaded" };
const ranks = { ready: 0, not_downloaded: 1, queued: 2, downloading: 3, stale: 4, incomplete: 5 };

export function downloadView(
  input: PlanningInput,
  { roots, selected, inherited, required, pinned }: ReturnType<typeof planDownloads>,
  rest: Pick<DownloadView, "catalogSpaces" | "settings" | "budget" | "paused" | "error">,
  active: Iterable<Active>,
  pendingAttachmentGrants?: ReadonlySet<string>,
): DownloadView {
  const pages = new Map<string, PageDownload>();
  const spaces = new Map<string, Totals>();
  const spaceHashes = new Map<string, Set<string>>();
  const accountHashes = new Set<string>();
  const pinnedHashes = new Set<string>();
  let pinnedBytes = 0;
  const account = { ...emptyTotals };
  for (const [id, bytes] of input.rowProjectionBytes ?? []) {
    if (input.catalog.has(id)) continue;
    account.used += bytes;
    account.total += bytes;
  }
  const reverse = new Map<string, string[]>();
  const dependants = new Set<string>();
  const activeByPage = new Map<string, Active[]>();
  for (const job of active) {
    const jobs = activeByPage.get(job.pageId) ?? [];
    jobs.push(job);
    activeByPage.set(job.pageId, jobs);
  }

  for (const { id, workspaceId, kind } of input.catalog.values()) {
    const state = input.stored.get(id);
    const source = input.databaseBytes?.get(id);
    const properties = input.rowProjectionBytes?.get(id) ?? 0;
    if (!state && !selected.has(id)) {
      // Viewing registrations survive unpinning. Removing metadata does not
      // reclaim those bytes or make them available to another reservation.
      account.used += (source ?? 0) + properties;
      account.total += (source ?? 0) + properties;
      continue;
    }
    const running = activeByPage.get(id);
    let used = (source ?? state?.bodyBytes ?? 0) + properties;
    let total = used;
    const keptByPin = pinned.has(id) || inherited.has(id);
    if (keptByPin) pinnedBytes += Math.max(used - properties, state?.bodyEstimate ?? 0) + Math.max(properties, state?.properties?.estimate ?? 0);
    const space = spaces.get(workspaceId) ?? { ...emptyTotals };
    const hashes = spaceHashes.get(workspaceId) ?? new Set<string>();
    spaces.set(workspaceId, space);
    spaceHashes.set(workspaceId, hashes);
    account.used += used;
    account.total += total;
    space.used += used;
    space.total += total;
    const pageHashes = new Set<string>();
    let originals: Map<string, number> | undefined;
    for (const asset of state?.assets ?? []) {
      const key = asset.hash ?? JSON.stringify([id, asset.id]);
      if (!pageHashes.has(key)) total += asset.size;
      if (!accountHashes.has(key)) account.total += asset.size;
      if (!hashes.has(key)) space.total += asset.size;
      if (keptByPin && !pinnedHashes.has(key)) {
        pinnedHashes.add(key);
        pinnedBytes += asset.size;
      }
      // Track verified bytes separately from manifest totals. An unverified
      // occurrence of a hash cannot hide a verified copy on another page.
      const verifiedKey = "#" + key;
      account.used += asset.stagedBytes;
      space.used += asset.stagedBytes;
      used += asset.stagedBytes;
      if (asset.verified) {
        if (!pageHashes.has(verifiedKey)) {
          used += asset.size;
          if (asset.hash) (originals ??= new Map()).set(asset.hash, asset.size);
        }
        if (!accountHashes.has(verifiedKey)) account.used += asset.size;
        if (!hashes.has(verifiedKey)) space.used += asset.size;
        pageHashes.add(verifiedKey);
        hashes.add(verifiedKey);
        accountHashes.add(verifiedKey);
      }
      pageHashes.add(key);
      hashes.add(key);
      accountHashes.add(key);
    }
    // A grant can change while a transfer holds the planning snapshot open.
    const checkingGrants = pendingAttachmentGrants?.has(id) || state?.assets.some((asset) => asset.grantPending);
    const reason =
      state?.reason ??
      (keptByPin && !input.rowProperties?.has(id) ? state?.properties?.reason : null) ??
      (!state?.manifest || checkingGrants ? state?.manifestReason : null) ??
      state?.assets.find((asset) => asset.reason)?.reason ??
      null;
    const found = new Set(state?.assets.map(({ id }) => id));
    const database = kind === "database" && roots.has(id);
    const rows = database ? input.databaseRows?.get(id) : undefined;
    const missingProperties = kind === "row" && keptByPin && input.rowProperties && (!input.rowProperties.has(id) || input.missingRowFiles?.has(id));
    const missing =
      missingProperties ||
      input.restrictedSurfaces?.has(id) ||
      (kind === "database" && !database) ||
      (database && (!rows || (state && sourceChanged(state, rows)) || rows.partial || rows.ids.some((row) => !selected.has(row)))) ||
      (state?.version && input.readers?.get(id) === "view" && !selected.has(id) && (!state.manifest || state.assets.some((asset) => !asset.verified))) ||
      state?.dependencies.some((source) => !input.catalog.has(source) || (!input.stored.has(source) && !selected.has(source))) ||
      (state?.manifest && (state.kind === "document" || !state.manifestDue) && state.requiredAssets.some((asset) => !found.has(asset)));
    let readiness: Readiness = notDownloaded;
    if (state?.version && state.manifest && !checkingGrants && state.assets.every((asset) => asset.verified)) {
      if (
        state.kind === "unsupported" ||
        // An older manifest cannot decide whether a replacement identity matches.
        (state.kind === "file" && (state.version === "file" || state.missingPdf ||
          (!state.manifestDue && (!state.fileIdentityMatches || !matchesPdf(state, state.assets))))) ||
        (input.supportedBodies && !input.supportedBodies.has(state.kind))
      )
        readiness = { status: "incomplete", reason: "body_unavailable" };
      else if (state.kind === "document" || (!state.manifestDue && !state.reason)) readiness = { status: "ready" };
      else if (state.manifestReason) readiness = { status: "incomplete", reason: state.manifestReason };
    }
    if (state?.wantedVersion && state.kind !== "file") readiness = { status: "stale" };
    if (selected.has(id) && readiness.status === "not_downloaded") readiness = { status: "queued", paused: rest.paused };
    if (running?.length && readiness.status !== "ready")
      readiness = { status: "downloading", bytes: Math.min(total, used + running.reduce((n, job) => n + job.bytes, 0)), total };
    if (readiness.status === "queued" && (rest.error === "storage" || rest.error === "network")) readiness = { status: "incomplete", reason: rest.error };
    if (missing || (reason && !running?.length)) readiness = { status: "incomplete", reason: reason ?? "dependency_unavailable" };
    const current = state?.generation === input.generation && state.kind === bodyKind(input.catalog.get(id)!);
    if (state && !current) {
      readiness = selected.has(id) ? { status: "queued", paused: rest.paused } : notDownloaded;
    }
    // A retry can set wantedVersion to the existing revision. Only a
    // different revision is evidence that the copy is out of date.
    const newer = !!(current && state.version && state.wantedVersion && state.wantedVersion !== state.version);
    let display = readiness;
    if (current && display.status === "ready" && (!state.bodyPresent || !state.bodyBytes)) {
      display = { status: "incomplete", reason: "body_unavailable" };
    } else if (current && state.manifestDue && state.manifestReason && !state.reason) {
      display = { status: "incomplete", reason: state.manifestReason };
    } else if ((current && state.manifestDue && display.status === "ready") || (display.status === "stale" && !newer)) {
      if (running?.length) display = { status: "downloading", bytes: 0, total: 0 };
      else display = selected.has(id) ? { status: "queued", paused: rest.paused } : notDownloaded;
    }
    // A File identity may arrive after publication. The eventual match can
    // prove readiness, but cannot date the new revision from its predecessor.
    const at = current && state.version && state.bodyPresent && !missingProperties && (!database || rows) && !(state.copyPending && display.status === "ready")
      ? state.completedAt
      : null;
    const outdated = newer || !!(current && state.copyPending && at !== null);
    pages.set(id, {
      copy: {
        readiness: display,
        outdated,
        updatedAt: at !== null && at > 0 && at <= 8.64e15 ? at : null,
        used: current ? used : 0,
        originals: current ? originals : undefined,
      },
      readiness,
      used,
      total,
      canRemove: !!state && !inherited.has(id) && !required.has(id),
      selected: selected.has(id),
      dependency: required.has(id),
      reader: input.readers?.get(id),
      protectedWork: input.dirty.has(id),
      cached: !!state?.cached,
    });
    for (const source of [...(state?.dependencies ?? []), ...(rows?.ids ?? [])]) {
      dependants.add(id);
      const parents = reverse.get(source) ?? [];
      parents.push(id);
      reverse.set(source, parents);
    }
  }
  // Propagate worsening states through reverse edges. Each node changes at
  // most once per rank, so cycles can be complete and graph depth is unbounded.
  const pending = [...pages.keys()];
  for (const source of pending) {
    const { readiness: state, copy } = pages.get(source)!;
    for (const id of reverse.get(source) ?? []) {
      const page = pages.get(id)!;
      let changed = false;
      if (ranks[state.status] > ranks[page.readiness.status]) {
        page.readiness = state.status === "not_downloaded" && page.selected ? { status: "queued", paused: rest.paused } : state;
        changed = true;
      }
      if (ranks[copy.readiness.status] > ranks[page.copy.readiness.status]) {
        page.copy.readiness = copy.readiness.status === "not_downloaded" && page.selected ? { status: "queued", paused: rest.paused } : copy.readiness;
        changed = true;
      }
      if (copy.outdated && !page.copy.outdated) {
        page.copy.outdated = true;
        changed = true;
      }
      if (changed) pending.push(id);
    }
  }
  if (reverse.size) resolveCopyTimes(pages, reverse, dependants);
  for (const [id, { readiness }] of pages) {
    const space = spaces.get(input.catalog.get(id)!.workspaceId)!;
    space.pages++;
    account.pages++;
    if (readiness.status === "ready") {
      space.ready++;
      account.ready++;
    }
  }
  return {
    ...rest,
    supportedBodies: input.supportedBodies ?? emptyView.supportedBodies,
    pinnedBytes,
    catalog: input.catalog,
    pages,
    spaces,
    account,
    pins: input.pins,
  };
}

// A dependent copy completes with its last verified source. An incomplete
// graph or an undated source cannot establish when it first became usable.
// Visit unknowns first, then newest first, so even cycles settle in one walk.
function resolveCopyTimes(pages: Map<string, PageDownload>, reverse: Map<string, string[]>, dependants: ReadonlySet<string>) {
  const sources: [string, number | null][] = [];
  for (const [id, { copy }] of pages) {
    if (dependants.has(id) && copy.readiness.status !== "ready") copy.updatedAt = null;
    if (reverse.has(id)) sources.push([id, copy.updatedAt]);
  }
  sources.sort(([, a], [, b]) => (b ?? Infinity) - (a ?? Infinity));
  const seen = new Set<string>();
  for (const [source, at] of sources) {
    const pending = [source];
    for (const id of pending) {
      if (seen.has(id)) continue;
      seen.add(id);
      const copy = pages.get(id)!.copy;
      if (at === null || (copy.updatedAt !== null && at > copy.updatedAt)) copy.updatedAt = at;
      for (const parent of reverse.get(id) ?? []) pending.push(parent);
    }
  }
}
