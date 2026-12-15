import type { PageFrame, SpaceFrame } from "../sync/types";

export const recentWindow = 30 * 24 * 60 * 60 * 1000;
const mib = 1024 * 1024;
export const defaultBudget = (freeBytes: number) => Math.min(2048 * mib, Math.max(0, Math.floor(freeBytes / 10)));
export const freeSpaceFloor = 1024 ** 3;
export const noRetry = Number.MAX_SAFE_INTEGER;
export type Selection = { kind: "space" | "page"; id: string };
export type Settings = { automatic: boolean; wifiOnly: boolean; budget: number | null };
export type Reason =
  "storage" | "free_space" | "budget" | "unsent" | "object_unavailable" | "dependency_unavailable" | "body_unavailable" | "integrity" | "network";
export type Pause = "account" | "offline" | "wifi" | "free_space" | "budget";
export type Readiness =
  | { status: "not_downloaded" | "ready" | "stale" }
  | { status: "queued"; paused?: Pause }
  | { status: "downloading"; bytes: number; total: number }
  | { status: "incomplete"; reason: Reason };

export type DownloadFrame = Pick<PageFrame, "id" | "kind" | "pageType" | "title" | "workspaceId">;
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
  kind: BodyKind;
  generation: string;
  version: string | null;
  wantedVersion: string | null;
  bodyBytes: number;
  bodyEstimate: number;
  dependencies: string[];
  requiredAssets: string[];
  manifest: boolean;
  checkedAt: number | null;
  manifestDue: boolean;
  checkAttempts: number;
  checkRetryAt: number;
  manifestAttempts: number;
  manifestRetryAt: number;
  manifestReason: Reason | null;
  attempts: number;
  retryAt: number;
  reason: Reason | null;
  assets: DownloadAsset[];
};

export type PlanningInput = {
  now: number;
  catalog: ReadonlyMap<string, DownloadFrame>;
  pins: readonly Selection[];
  visits: ReadonlyMap<string, Visit>;
  stored: ReadonlyMap<string, DownloadPage>;
  dirty: ReadonlySet<string>;
  automatic: boolean;
  generation: string;
  dormantExpiry?: number;
};
export type FetchJob =
  | { kind: "body"; page: DownloadFrame; kindOfBody: BodyKind }
  | { kind: "manifest"; page: DownloadFrame }
  | { kind: "asset"; page: DownloadFrame; asset: DownloadAsset };

export function planDownloads({ catalog, pins, visits, stored, dirty, now, automatic, generation, dormantExpiry }: PlanningInput) {
  const pinnedPages = new Set(pins.filter(({ kind }) => kind === "page").map(({ id }) => id));
  const pinnedSpaces = new Set(pins.filter(({ kind }) => kind === "space").map(({ id }) => id));
  const selected = new Set<string>();
  const recent = new Set<string>();
  const inherited = new Set<string>();
  let next = dormantExpiry ?? Infinity;
  for (const { id, workspaceId } of catalog.values()) {
    const visit = visits.get(id);
    const expiry = visit && !visit.removed ? Math.min(now, visit.at) + recentWindow : 0;
    if (expiry > now) {
      recent.add(id);
      next = Math.min(next, expiry);
    }
    if (pinnedSpaces.has(workspaceId)) inherited.add(id);
    if (pinnedPages.has(id) || inherited.has(id) || (automatic && recent.has(id) && !visit?.budgetEvicted)) selected.add(id);
  }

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
  const protectedPages = new Set([...pinnedPages, ...inherited, ...dirty].filter((id) => catalog.has(id)));
  follow(protectedPages);
  const pinned = new Set([...pinnedPages, ...inherited]);
  follow(pinned);
  follow(selected);
  const retained = new Set([...selected, ...[...recent].filter((id) => !visits.get(id)?.budgetEvicted), ...[...dirty].filter((id) => catalog.has(id))]);
  if (retained.size !== selected.size) follow(retained);

  const remove = [...stored.values()]
    .filter((entry) => !catalog.has(entry.id) || !retained.has(entry.id))
    .sort((a, b) => (visits.get(a.id)?.at ?? 0) - (visits.get(b.id)?.at ?? 0));
  const fetch: FetchJob[] = [];
  for (const id of selected) {
    const page = catalog.get(id)!;
    const kindOfBody = bodyKind(page);
    const state = stored.get(id);
    if (!state || state.generation !== generation || state.kind !== kindOfBody) {
      fetch.push({ kind: "body", page, kindOfBody });
      continue;
    }
    const bodyMissing = state.version === null || state.wantedVersion !== null;
    if (bodyMissing && state.retryAt <= now) {
      fetch.push({ kind: "body", page, kindOfBody });
      continue;
    }
    if (bodyMissing) next = Math.min(next, state.retryAt);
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
  return { selected, inherited, required, protectedPages, pinned, remove, fetch, next };
}

export type PageDownload = { readiness: Readiness; used: number; total: number; canRemove: boolean };
export type Totals = { used: number; total: number; ready: number; pages: number };
export type DownloadView = {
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
  pages: new Map(),
  spaces: new Map(),
  account: emptyTotals,
  pins: [],
  catalog: new Map(),
  catalogSpaces: new Map(),
  settings: { automatic: true, wifiOnly: true, budget: null },
  budget: 0,
  pinnedBytes: 0,
};
export const notDownloaded: Readiness = { status: "not_downloaded" };
const ranks = { ready: 0, not_downloaded: 1, queued: 2, downloading: 3, stale: 4, incomplete: 5 };

export function downloadView(
  input: PlanningInput,
  { selected, inherited, required, pinned }: ReturnType<typeof planDownloads>,
  rest: Pick<DownloadView, "catalogSpaces" | "settings" | "budget" | "paused" | "error">,
  active: Iterable<Active>,
): DownloadView {
  const pages = new Map<string, PageDownload>();
  const spaces = new Map<string, Totals>();
  const spaceHashes = new Map<string, Set<string>>();
  const accountHashes = new Set<string>();
  const pinnedHashes = new Set<string>();
  let pinnedBytes = 0;
  const account = { ...emptyTotals };
  const reverse = new Map<string, string[]>();
  const activeByPage = new Map<string, Active[]>();
  for (const job of active) {
    const jobs = activeByPage.get(job.pageId) ?? [];
    jobs.push(job);
    activeByPage.set(job.pageId, jobs);
  }

  for (const { id, workspaceId } of input.catalog.values()) {
    const state = input.stored.get(id);
    if (!state && !selected.has(id)) continue;
    const running = activeByPage.get(id);
    let used = state?.bodyBytes ?? 0;
    let total = used;
    if (pinned.has(id)) pinnedBytes += Math.max(used, state?.bodyEstimate ?? 0);
    const space = spaces.get(workspaceId) ?? { ...emptyTotals };
    const hashes = spaceHashes.get(workspaceId) ?? new Set<string>();
    spaces.set(workspaceId, space);
    spaceHashes.set(workspaceId, hashes);
    account.used += used;
    account.total += total;
    space.used += used;
    space.total += total;
    const pageHashes = new Set<string>();
    for (const asset of state?.assets ?? []) {
      const key = asset.hash ?? JSON.stringify([id, asset.id]);
      if (!pageHashes.has(key)) total += asset.size;
      if (!accountHashes.has(key)) account.total += asset.size;
      if (!hashes.has(key)) space.total += asset.size;
      if (pinned.has(id) && !pinnedHashes.has(key)) {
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
        if (!pageHashes.has(verifiedKey)) used += asset.size;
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
    const checkingGrants = state?.assets.some((asset) => asset.grantPending);
    const reason =
      state?.reason ?? (!state?.manifest || checkingGrants ? state?.manifestReason : null) ?? state?.assets.find((asset) => asset.reason)?.reason ?? null;
    const found = new Set(state?.assets.map(({ id }) => id));
    const missing =
      state?.dependencies.some((source) => !input.catalog.has(source)) || (state?.manifest && state.requiredAssets.some((asset) => !found.has(asset)));
    let readiness: Readiness = notDownloaded;
    if (state?.version && state.manifest && state.assets.every((asset) => asset.verified && !asset.grantPending)) readiness = { status: "ready" };
    if (state?.wantedVersion) readiness = { status: "stale" };
    if (selected.has(id) && readiness.status === "not_downloaded") readiness = { status: "queued", paused: rest.paused };
    if (running?.length && readiness.status !== "ready")
      readiness = { status: "downloading", bytes: Math.min(total, used + running.reduce((n, job) => n + job.bytes, 0)), total };
    if (readiness.status === "queued" && rest.error === "storage") readiness = { status: "incomplete", reason: "storage" };
    if ((reason || missing) && !running?.length) readiness = { status: "incomplete", reason: reason ?? "dependency_unavailable" };
    if (state && (state.generation !== input.generation || state.kind !== bodyKind(input.catalog.get(id)!))) {
      readiness = selected.has(id) ? { status: "queued", paused: rest.paused } : notDownloaded;
    }
    pages.set(id, { readiness, used, total, canRemove: !!state && !inherited.has(id) && !required.has(id) });
    for (const source of state?.dependencies ?? []) {
      const dependants = reverse.get(source) ?? [];
      dependants.push(id);
      reverse.set(source, dependants);
    }
  }
  // Propagate worsening states through reverse edges. Each node changes at
  // most once per rank, so cycles can be complete and graph depth is unbounded.
  const pending = [...pages.keys()];
  for (const source of pending) {
    const state = pages.get(source)!.readiness;
    for (const id of reverse.get(source) ?? []) {
      const page = pages.get(id)!;
      if (ranks[state.status] <= ranks[page.readiness.status]) continue;
      page.readiness = state.status === "not_downloaded" ? { status: "queued", paused: rest.paused } : state;
      pending.push(id);
    }
  }
  for (const [id, { readiness }] of pages) {
    const space = spaces.get(input.catalog.get(id)!.workspaceId)!;
    space.pages++;
    account.pages++;
    if (readiness.status === "ready") {
      space.ready++;
      account.ready++;
    }
  }
  return { ...rest, pinnedBytes, catalog: input.catalog, pages, spaces, account, pins: input.pins };
}
