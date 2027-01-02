import { pageTypeGlyph } from "../design/tokens";
import type { Locale } from "../reuse/i18n";
import type { Translate } from "../sidebar/model";
import { shortcutGrants } from "../sidebar/readAccess";
import type { SpaceFrame } from "../sync/types";
import type { PageNode } from "../sync/view";
import { bodyKind, type DownloadFrame, type DownloadView, type Selection } from "./model";
import type { LocalTree } from "./settingsSource";

export const selectionKey = ({ kind, id }: Selection) => kind + ":" + id;

export function pinState(view: DownloadView, nodes: ReadonlyMap<string, DownloadNode>) {
  const direct = new Set(view.pins.map(selectionKey));
  return (target: Selection) => {
    const node = nodes.get(selectionKey(target));
    const page = node?.target && node.page;
    const download = page && view.pages.get(page.id);
    // Queue publications can lag a grant change for the duration of a transfer.
    // Only the current hierarchy can supply the inherited action and its title.
    const space = page && !page.retentionOnly && direct.has("space:" + page.workspaceId) ? nodes.get("space:" + page.workspaceId) : undefined;
    const pinned = !!node?.target && direct.has(node.key);
    return {
      direct: pinned,
      space: space?.target && { id: space.target.id, name: space.title },
      canRetry:
        !!page &&
        !!download?.selected &&
        download.copy.readiness.status === "incomplete" &&
        (download.copy.readiness.reason !== "body_unavailable" || view.supportedBodies.has(bodyKind(page))) &&
        !!(pinned || space || download.dependency || download.reader === "load"),
      dependency: !!download?.dependency,
      temporary: !!download?.reader,
      protectedWork: !!download?.protectedWork,
    };
  };
}

export type DownloadNode = {
  key: string;
  title: string;
  symbol: string;
  target?: Selection;
  page?: DownloadFrame;
  coveragePending?: boolean;
  children: DownloadNode[];
};

// The sidebar owns placement and ordering, including moves still in the
// outbox. Only the download catalog and current source grants admit targets.
export function downloadHierarchy(
  local: LocalTree,
  { catalog, catalogSpaces }: Pick<DownloadView, "catalog" | "catalogSpaces">,
  guest: boolean | undefined,
  t: Translate,
) {
  const { tree, rows } = local;
  const roots: DownloadNode[] = [];
  const nodes = new Map<string, DownloadNode>();
  if (tree.grantsPending) return { roots, nodes };
  const group = (key: string, title: string, symbol: string, target?: Selection): DownloadNode => {
    const node = { key, title, symbol, target, children: [] };
    nodes.set(key, node);
    return node;
  };
  const shared = group("shared", t("sidebar.shared"), "person.2");
  const other = group("other", t("mobileDownloads.otherPages"), "doc.on.doc");
  const favorites = group("favorites", t("favorites.title"), "star");
  const specials = new Set([tree.sidebar?.homePageId]);
  const references = new Map([...tree.favorites, ...(tree.unlisted ?? []), ...tree.recents].map((page) => [page.id, page]));
  // A busy queue can still contain a previous shortcut. Require the current
  // account page reference as well as a non-projected download grant.
  const memberSpace = (space: SpaceFrame) => space.kind === "shared" && catalogSpaces.get(space.id)?.kind === "shared";
  const { home } = shortcutGrants(tree.sidebar, catalog, guest, references);
  const restricted = guest ?? (!tree.sidebar || (!home && !tree.spaces.some(({ space }) => memberSpace(space))));
  const hidden = new Set<string>();
  if (restricted) {
    // Keep membership-only references fenced. A current direct share can
    // outlive the space grant still cached by a busy queue.
    for (const id of catalogSpaces.keys()) hidden.add(id);
    for (const { page } of tree.shared) hidden.delete(page.workspaceId);
    for (const { space } of tree.spaces) hidden.add(space.id);
    for (const id of specials) {
      if (!id) continue;
      const frame = catalog.get(id);
      const page = references.get(id);
      if (frame) hidden.add(frame.workspaceId);
      if (page) hidden.add(page.workspaceId);
    }
    // A missing shortcut frame can leave only unlisted children identifying
    // the account workspace. Fence their descendants and projected rows too.
    for (const page of tree.unlisted ?? []) if (page.parentId && specials.has(page.parentId)) hidden.add(page.workspaceId);
  }
  const pages = new Map<string, DownloadNode>();
  const pageNode = (frame: DownloadFrame, title?: string, symbol?: string) => {
    const { id } = frame;
    const kind = bodyKind(frame);
    const glyph = pageTypeGlyph[kind === "unsupported" ? "unknown" : kind];
    // Keep the current placement and children during a move. Until the
    // queue agrees, neither surface can act on its old selection or copy.
    const queued = catalog.get(id);
    const aligned = queued ? queued.workspaceId === frame.workspaceId && bodyKind(queued) === kind : frame.retentionOnly;
    const node = group(
      "page:" + id,
      title || frame.title.trim() || t("common.untitled"),
      symbol ?? (frame.kind === "row" ? "rectangle.split.3x1" : glyph.sfSymbol),
      // Of a database that somebody has some projects of, what is kept of them is listed here. It is no place by itself.
      aligned && !frame.partial ? { kind: "page", id } : undefined,
    );
    node.page = frame;
    pages.set(id, node);
    return node;
  };
  const pendingSpaces = new Set<string>();
  const grant = (id: string, current = references.get(id)) => {
    const frame = catalog.get(id);
    // New local placement may lead the queue. Do not count ungranted
    // titles, but avoid certifying an incomplete catalog as a full space.
    if (current && (!frame || frame.retentionOnly)) pendingSpaces.add(current.workspaceId);
    if (!current || !frame || frame.retentionOnly || (restricted && specials.has(id)) || hidden.has(frame.workspaceId) || hidden.has(current.workspaceId))
      return;
    return current;
  };
  if (!restricted && home) {
    const frame = grant(home.id);
    if (frame) roots.push(pageNode(frame, t("home.title"), "house"));
  }

  const spaceStart = roots.length;
  function forest(branch: PageNode[], section: DownloadNode) {
    const stack = branch.map((node) => ({ node, parent: section })).reverse();
    const seen = new Set<string>();
    while (stack.length) {
      const { node, parent } = stack.pop()!;
      const { page, children } = node;
      if (seen.has(page.id)) continue;
      seen.add(page.id);
      const frame = grant(page.id, page);
      let next = parent;
      if (frame && !pages.has(page.id)) {
        next = pageNode(frame, page.title.trim() || t("common.untitled"));
        parent.children.push(next);
      }
      // A missing parent neither authorizes nor hides an authorized child.
      for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i]!, parent: next });
    }
  }
  if (!restricted) {
    for (const { space, roots: branch } of tree.spaces) {
      const key = "space:" + space.id;
      if (!memberSpace(space) || nodes.has(key)) continue;
      const node = group(key, space.name.trim() || t("common.untitled"), "person.2", { kind: "space", id: space.id });
      roots.push(node);
      forest(branch, node);
    }
  }
  forest(tree.shared, shared);

  // Place ordinary catalog rows at their database, including those also
  // referenced by Favorites. A projection-only row never inherits a space pin.
  const extras = new Map<string, { node: DownloadNode; parentId: string | null }>();
  for (const row of rows) {
    if (hidden.has(row.workspaceId)) continue;
    const database = pages.get(row.parentId)?.page ?? grant(row.parentId);
    if (!database || database.kind !== "database" || database.workspaceId !== row.workspaceId || pages.has(row.id) || specials.has(row.id)) continue;
    if (catalog.get(database.id)?.workspaceId !== database.workspaceId) continue;
    // A row's independent source grant cannot revive a revoked catalog
    // location or silently move a catalog entry to a different database.
    const reference = references.get(row.id);
    if (reference && (reference.workspaceId !== row.workspaceId || reference.parentId !== row.parentId)) continue;
    const frame = reference ? grant(row.id) : row;
    if (!frame) continue;
    extras.set(row.id, { node: pageNode(frame, reference?.title.trim()), parentId: row.parentId });
  }
  for (const page of references.values()) {
    const frame = grant(page.id);
    if (!frame || pages.has(page.id)) continue;
    extras.set(page.id, { node: pageNode(frame, page.title.trim() || t("common.untitled")), parentId: page.parentId });
  }
  const favoriteIds = new Set(tree.favorites.map(({ id }) => id));
  // Attach each extra once. Break cycles at the first repeated ID and keep
  // dangling references selectable without manufacturing a parent or space.
  const attached = new Set<string>();
  for (const id of extras.keys()) {
    let cursor: string | null = id;
    const chain = new Set<string>();
    while (cursor && extras.has(cursor) && !attached.has(cursor)) {
      if (chain.has(cursor)) {
        extras.get(cursor)!.parentId = null;
        break;
      }
      chain.add(cursor);
      cursor = extras.get(cursor)!.parentId;
    }
    for (const child of chain) attached.add(child);
  }
  const parts = [...extras].filter(([, { node }]) => node.page!.partial);
  for (const [id, { node, parentId }] of [...[...extras].filter(([, { node }]) => !node.page!.partial), ...parts]) {
    if (node.page!.partial && !node.children.length) continue;
    const parent = parentId && pages.get(parentId);
    const workspaceId = node.page!.workspaceId;
    const section = parent && parent.page?.workspaceId === workspaceId ? parent : nodes.get("space:" + workspaceId);
    (section ?? (favoriteIds.has(id) ? favorites : other)).children.push(node);
  }
  for (const id of pendingSpaces) {
    const space = nodes.get("space:" + id);
    if (space?.target) space.coveragePending = true;
  }
  if (favorites.children.length) roots.splice(spaceStart, 0, favorites);
  if (shared.children.length) roots.push(shared);
  if (other.children.length) roots.push(other);
  return { roots, nodes };
}

export type SpaceSummary = {
  total: number;
  ready: number;
  used: number;
  outdated: boolean;
  uncertain: boolean;
  updatedAt: number | null;
};

// A space follows membership, not visual nesting, search, or pin ownership.
// Rebuild its byte union from authorized pages only. The queue's budget totals
// also include projection-only rows and can lag a move or revocation.
export function spaceSummaries(view: DownloadView, nodes: ReadonlyMap<string, DownloadNode>) {
  const summaries = new Map<string, SpaceSummary>();
  const hashes = new Map<string, Set<string>>();
  const undated = new Set<string>();
  for (const { target, coveragePending } of nodes.values()) {
    if (target?.kind !== "space") continue;
    summaries.set(target.id, { total: 0, ready: 0, used: 0, outdated: false, uncertain: !!coveragePending, updatedAt: null });
    hashes.set(target.id, new Set());
  }
  for (const { id, workspaceId, retentionOnly } of view.catalog.values()) {
    const summary = summaries.get(workspaceId);
    if (!summary || retentionOnly) continue;
    const node = nodes.get("page:" + id);
    if (!node?.target || node.page?.retentionOnly || node.page?.workspaceId !== workspaceId) summary.uncertain = true;
  }
  for (const { page, target } of nodes.values()) {
    if (!page || page.retentionOnly) continue;
    const summary = summaries.get(page.workspaceId);
    if (!summary) continue;
    if (!target) {
      summary.uncertain = true;
      continue;
    }
    summary.total++;
    const copy = view.pages.get(page.id)?.copy;
    if (!copy) continue;
    if (copy.readiness.status === "ready" && !copy.outdated && view.supportedBodies.has(bodyKind(page))) {
      summary.ready++;
      if (copy.updatedAt === null) undated.add(page.workspaceId);
    }
    summary.outdated ||= copy.outdated;
    if (copy.updatedAt !== null) summary.updatedAt = Math.max(summary.updatedAt ?? 0, copy.updatedAt);
    summary.used += copy.used;
    const seen = hashes.get(page.workspaceId)!;
    for (const [hash, size] of copy.originals ?? []) {
      if (seen.has(hash)) summary.used -= size;
      else seen.add(hash);
    }
  }
  for (const id of undated) summaries.get(id)!.updatedAt = null;
  return summaries;
}

export type DownloadRow = { node: DownloadNode; depth: number; expanded: boolean; expandable: boolean };

export function visibleDownloads(roots: DownloadNode[], toggled: ReadonlySet<string>, query: string, locale: Locale, filter?: (target: Selection) => boolean) {
  const term = query.trim().toLocaleLowerCase(locale);
  const matching = new Set<string>();
  const filtering = !!term || !!filter;
  if (filtering) {
    const all = [...roots];
    for (const node of all) for (const child of node.children) all.push(child);
    for (const node of all.reverse()) {
      const eligible = filter ? node.target && filter(node.target) : node.target || node.page;
      if ((eligible && node.title.toLocaleLowerCase(locale).includes(term)) || node.children.some((child) => matching.has(child.key))) matching.add(node.key);
    }
  }
  const visible = (node: DownloadNode) => !filtering || matching.has(node.key);
  const stack = roots.map((node) => ({ node, depth: 0 })).reverse();
  const result: DownloadRow[] = [];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (!visible(node)) continue;
    const expandable = node.children.some(visible);
    const expanded = expandable && (filtering || !node.page) !== toggled.has(node.key);
    result.push({ node, depth, expanded, expandable });
    if (expanded) for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, depth: depth + 1 });
  }
  return result;
}
