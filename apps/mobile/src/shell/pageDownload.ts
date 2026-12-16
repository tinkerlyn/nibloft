import { pinState, type DownloadNode } from "../downloads/hierarchy";
import { pauses, reasons } from "../downloads/messages";
import { bodyKind, notDownloaded, type DownloadView, type Readiness } from "../downloads/model";
import type { Locale } from "../reuse/i18n";
import type { Target, Translate } from "../sidebar/model";
import type { PageTree } from "../sync";
import type { PageFrame } from "../sync/types";

export type DownloadTarget = { id: string; projection?: string; grant: PageFrame };

/** The Inbox shortcut already navigates to its page. Only Home renders a page behind a destination. */
export function downloadTarget(
  target: Target,
  pages: ReadonlyMap<string, PageFrame>,
  sidebar: PageTree["sidebar"],
  guest: boolean,
): DownloadTarget | undefined {
  const id = target.type === "page" ? target.id : target.id === "home" && !guest ? sidebar?.homePageId : undefined;
  if (!id || (guest && (id === sidebar?.homePageId || id === sidebar?.inboxPageId))) return;
  const frame = pages.get(id);
  const database = target.type === "page" && target.databaseId;
  if (frame) {
    if (database && (frame.kind !== "row" || frame.parentId !== database)) return;
    return { id, grant: frame };
  }
  const source = database && pages.get(database);
  if (source && database !== id && source.kind === "database") return { id, projection: source.id, grant: source };
}

export function pageDownload(view: DownloadView, target: DownloadTarget, nodes: ReadonlyMap<string, DownloadNode>) {
  if (view.paused === "account") return;
  const { id, projection, grant } = target;
  const node = nodes.get("page:" + id);
  const page = node?.target && node.page;
  if (!page || page.workspaceId !== grant.workspaceId) return;
  // A projection-only row must still belong to this particular source database.
  if (projection) {
    if (page.kind !== "row" || !page.retentionOnly || view.catalog.get(projection)?.kind !== "database") return;
  } else if (page.retentionOnly) return;
  const { direct, space } = pinState(view, nodes)({ kind: "page", id });
  const supported = view.supportedBodies.has(bodyKind(page));
  const copy = view.pages.get(id)?.copy;
  return { exact: direct, inherited: !!space, supported, readiness: copy?.readiness ?? notDownloaded, outdated: !!copy?.outdated };
}

type State = NonNullable<ReturnType<typeof pageDownload>>;

function statusText(readiness: Readiness, t: Translate, locale: Locale) {
  switch (readiness.status) {
    case "ready":
      return t("mobileDownloads.ready");
    case "stale":
      return t("mobileDownloads.stale");
    case "incomplete":
      return t(reasons[readiness.reason]);
    case "queued":
      return t(readiness.paused ? pauses[readiness.paused] : "mobileDownloads.queued");
    case "downloading": {
      if (!readiness.total) return t("mobilePageOffline.downloading");
      // A byte estimate can be exhausted before the manifest or dependent pages have been checked.
      const fraction = Math.min(0.99, Math.floor((100 * readiness.bytes) / readiness.total) / 100);
      return t("mobilePageOffline.progress", { percent: new Intl.NumberFormat(locale, { style: "percent" }).format(fraction) });
    }
    case "not_downloaded":
      return t("mobileDownloads.notDownloaded");
  }
}

export function downloadButton({ exact, inherited, supported, readiness, outdated }: State, title: string, t: Translate, locale: Locale) {
  const kept = exact || inherited;
  const checked = kept && supported && !outdated && readiness.status === "ready";
  const action = exact
    ? t(inherited ? "mobilePageOffline.stop" : "mobileDownloads.unpin")
    : inherited
      ? t("mobilePageOffline.manage")
      : t("documentReader.keepOffline");
  const source = inherited
    ? t(exact ? "mobilePageOffline.both" : "mobilePageOffline.space")
    : t(exact ? "mobilePageOffline.selected" : "mobilePageOffline.off");
  const status = !supported
    ? t("mobilePageOffline.unsupported")
    : !kept && readiness.status === "ready"
      ? t("mobilePageOffline.temporary")
      : statusText(readiness, t, locale);
  let symbol = "arrow.down.circle";
  if (checked) symbol = "checkmark.circle.fill";
  else if (kept) {
    if (!supported || readiness.status === "incomplete") symbol = "exclamationmark.circle";
    else if (readiness.status === "stale") symbol = "arrow.clockwise.circle";
    else if (readiness.status === "downloading") symbol = "arrow.down.circle.fill";
    else if (readiness.status === "queued" && readiness.paused) symbol = "pause.circle";
    else symbol = "clock";
  }
  return {
    symbol,
    checked,
    label: t("mobileDownloads.rowAction", { action, title }),
    value: [source, outdated && readiness.status !== "stale" && t("mobileDownloads.outdated"), status].filter(Boolean).join(" · "),
    hint: exact && !inherited ? t("mobileDownloads.unpinHelp") : undefined,
    manage: t("mobilePageOffline.manage"),
  };
}
