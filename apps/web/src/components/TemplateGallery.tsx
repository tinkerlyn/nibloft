// Adapted from Nootion by Boris Tronquoy (AGPL-3.0-only), 2026-12-16.
// https://github.com/btronquo/Nootion/blob/3161f7606c3cac73ac2ec87e1d4ddeb762d15a1d/apps/web/src/components/TemplateGallery.tsx
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Database, FileText, LayoutTemplate, Search, X } from "lucide-react";
import { currentLocale, t, type GalleryList, type GalleryTemplate, type PageDetail } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import {
  applyGallery,
  availableTemplates,
  canBrowse,
  filters,
  galleryCandidate,
  galleryError,
  galleryMatches,
  galleryRequest,
  forgetGallery,
  pendingGallery,
  startGallery,
  writableSpace,
  type GalleryFilter,
} from "../lib/gallery";
import { pageIcon } from "../lib/icons";
import { canUseOfflineOwner } from "../lib/offline";
import { keys, useRefreshPages, useWorkspaces } from "../lib/queries";
import { getSessionUser, useSession } from "../lib/session";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { pageTitle } from "../lib/tree";
import { Button, Select } from "./ui";

/** Independent of the custom template list. A direct page grant can also allow a fill. */
export function usePageGallery(page: PageDetail, blank: boolean) {
  const { user } = useSession();
  const account = user && canBrowse(user.role) ? user.id : undefined;
  const candidate = !!account && galleryCandidate(page, blank);
  const check = useQuery({
    queryKey: [...keys.galleryDestinations, page.id, account, page.workspaceId, page.parentId, page.role],
    enabled: candidate,
    queryFn: ({ signal }) => api<{ eligible: boolean }>(`/gallery/destination/${encodeURIComponent(page.id)}`, { signal }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
  });
  // A refetch keeps the last successful data even after access has changed.
  const eligible = candidate && check.isSuccess && check.fetchStatus === "idle" && check.data?.eligible === true;
  return { account, eligible, checking: candidate && check.isFetching, recheck: check.refetch };
}

type Props = {
  account: string;
  workspaceId?: string;
  /** A page of that space: the template is created as its subpage, and the space can't be changed. */
  parent?: { id: string; title: string; breadcrumb: readonly { id: string }[] };
  destination?: { page: PageDetail; eligible: boolean; checking?: boolean; blank?: boolean };
  /** What to do with a new page, instead of opening it. */
  onCreated?: (id: string) => void;
  onClose: () => void;
};

export function TemplateGallery({ account, workspaceId, parent, destination, onCreated, onClose }: Props) {
  const page = destination?.page;
  const pageId = page?.id;
  const [originalPageId] = useState(pageId);
  const [attempt, setAttempt] = useState(() => pendingGallery(account, pageId ? { pageId } : workspaceId ? { workspaceId, parentId: parent?.id } : undefined));
  const [selected, setSelected] = useState(attempt?.body.id);
  const [spaceId, setSpaceId] = useState(workspaceId ?? "");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const lastCard = useRef<string>(undefined);
  const request = useRef<AbortController | null>(null);
  const [stamp] = useState(sessionStamp);
  const qc = useQueryClient();
  const refresh = useRefreshPages();
  const navigate = useNavigate();
  const spaces = useWorkspaces();
  const writable = spaces.isSuccess ? spaces.data.filter(writableSpace) : [];
  const space = writable.find((w) => w.id === spaceId);
  const active = () => {
    const user = getSessionUser();
    return user?.id === account && canBrowse(user.role) && canUseOfflineOwner(account) && sessionStamp() === stamp;
  };
  const locale = attempt?.body.locale ?? currentLocale();
  const gallery = useQuery({
    queryKey: ["gallery", account, locale],
    queryFn: ({ signal }) =>
      galleryRequest(account, active, AbortSignal.any([signal, AbortSignal.timeout(30000)]), (signal) =>
        api<GalleryList>(`/gallery?locale=${locale}`, { signal }),
      ),
    gcTime: 0,
    retry: false,
  });
  const all = availableTemplates(gallery.isSuccess ? gallery.data.templates : [], page ?? parent);
  const results = all.filter((tpl) => galleryMatches(tpl, "all", query));
  const list = results.filter((tpl) => galleryMatches(tpl, filter));
  const current = all.find((tpl) => tpl.id === selected);
  const missing = selected && gallery.isSuccess && !current;
  const stale = !page && !!spaceId && !space && spaces.isSuccess;
  const allowed = pageId === originalPageId && (destination ? destination.eligible : !!space);
  const unavailable = gallery.error instanceof ApiError && [401, 403, 404].includes(gallery.error.status);
  const cannotLoad = gallery.isError || (!page && spaces.isError);
  useEffect(() => {
    if (!unavailable) return;
    void qc.invalidateQueries({ queryKey: ["me"] });
    void qc.invalidateQueries({ queryKey: keys.workspaces });
    if (pageId) {
      void qc.invalidateQueries({ queryKey: keys.page(pageId) });
      void qc.resetQueries({ queryKey: [...keys.galleryDestinations, pageId] });
    }
  }, [qc, unavailable, pageId]);
  // The target or source can disappear while /auth/me is in flight.
  const ready = useRef(false);
  useLayoutEffect(() => {
    ready.current = !!current && allowed && !cannotLoad;
  }, [current, allowed, cannotLoad]);

  function close() {
    request.current?.abort();
    onClose();
  }

  const closeOnSessionChange = useEffectEvent(onClose);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const unsubscribe = subscribeToSessionChange(() => {
      if (sessionStamp() === stamp) return;
      request.current?.abort();
      void qc.invalidateQueries({ queryKey: ["me"] });
      closeOnSessionChange();
    });
    return () => {
      unsubscribe();
      request.current?.abort();
      el.close();
    };
  }, [stamp, qc]);

  useLayoutEffect(() => {
    if (selected) {
      back.current?.focus();
      lastCard.current = selected;
    } else if (lastCard.current) {
      const cards = dialog.current?.querySelectorAll<HTMLButtonElement>("[data-gallery-card]");
      const card = Array.from(cards ?? []).find((c) => c.dataset.galleryCard === lastCard.current);
      (card ?? search.current)?.focus();
    } else if (window.matchMedia?.("(hover: hover)").matches) search.current?.focus();
  }, [selected]);

  function browse() {
    if (attempt) forgetGallery(account, attempt);
    setAttempt(undefined);
    setSelected(undefined);
    setError("");
  }

  async function submit() {
    if (request.current || !current || !gallery.data || !allowed || cannotLoad) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    let action = attempt;
    let sent = false;
    try {
      action ??= startGallery(account, {
        id: current.id,
        locale: gallery.data.locale,
        ...(page ? { pageId: page.id } : { workspaceId: space!.id, ...(parent ? { parentId: parent.id } : {}) }),
      });
      const submission = action;
      const id = await galleryRequest(account, active, AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]), (signal) => {
        if (!ready.current) throw new ApiError(404, "not_found", t("gallery.unavailable"));
        sent = true;
        return applyGallery(submission, signal);
      });
      if (controller.signal.aborted || !active()) return;
      forgetGallery(account, action);
      void refresh();
      void qc.invalidateQueries({ queryKey: keys.workspaces });
      onClose();
      if (!page) {
        if (onCreated) onCreated(id);
        else void navigate(`/page/${id}`);
      }
    } catch (cause) {
      if (controller.signal.aborted || !active()) return;
      const failure = galleryError(cause);
      // Losing the session during preflight tells us nothing about an earlier, uncertain copy.
      const retain = failure.retry || (!!attempt && !sent);
      if (!retain && action) forgetGallery(account, action);
      if (!failure.retry && cause instanceof ApiError && [401, 403, 404, 409, 423].includes(cause.status)) {
        void refresh();
        void qc.invalidateQueries({ queryKey: keys.workspaces });
        void qc.invalidateQueries({ queryKey: ["me"] });
        void gallery.refetch();
      }
      setAttempt(retain ? action : undefined);
      setError(failure.message);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  const warning = cannotLoad
    ? t(unavailable ? "gallery.unavailable" : "gallery.loadFailed")
    : missing || stale || pageId !== originalPageId
      ? t("gallery.unavailable")
      : destination && !destination.eligible && !destination.checking
        ? error || t(page?.locked ? "error.pageLocked" : destination.blank === false ? "gallery.notEmpty" : "gallery.unavailable")
        : !page && spaces.isSuccess && !writable.length
          ? t("gallery.noSpace")
          : "";
  return (
    <dialog
      ref={dialog}
      aria-label={t("gallery.title")}
      data-template-gallery
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className="nt-dialog m-auto w-[min(60rem,96vw)] max-w-none rounded-xl border border-neutral-200 bg-white text-neutral-900 shadow-xl backdrop:bg-black/35 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <div className="flex h-[min(44rem,90dvh)] flex-col overflow-y-auto">
        <header className="flex flex-wrap items-center gap-2 border-b border-neutral-200 px-4 py-3 sm:px-6 dark:border-neutral-800">
          <h2 className="mr-auto flex items-center gap-2 text-lg font-semibold">
            <LayoutTemplate size={19} /> {t("gallery.title")}
          </h2>
          {page ? (
            <span className="order-last w-full truncate text-sm text-neutral-600 sm:order-none sm:w-auto sm:max-w-64 dark:text-neutral-300" data-gallery-target>
              {t("gallery.intoPage", { title: pageTitle(page.title) })}
            </span>
          ) : parent ? (
            <span className="order-last w-full truncate text-sm text-neutral-600 sm:order-none sm:w-auto sm:max-w-64 dark:text-neutral-300" data-gallery-target>
              {t("gallery.intoSubpage", { title: pageTitle(parent.title) })}
            </span>
          ) : (
            <label className="order-last flex w-full items-center gap-2 text-sm sm:order-none sm:w-auto">
              <span className="shrink-0">{t("gallery.createIn")}</span>
              <Select
                className="min-w-0 flex-1 sm:max-w-56"
                data-gallery-space
                value={space?.id ?? ""}
                disabled={!!attempt || busy || !writable.length}
                onChange={(e) => {
                  const workspaceId = e.target.value;
                  const saved = pendingGallery(account, { workspaceId });
                  setSpaceId(workspaceId);
                  if (saved) {
                    setAttempt(saved);
                    setSelected(saved.body.id);
                  }
                  setError("");
                }}
              >
                <option value="" disabled>
                  {t(stale ? "gallery.stale" : "gallery.choose")}
                </option>
                {writable.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <Button variant="ghost" aria-label={t("common.close")} onClick={close}>
            <X size={18} />
          </Button>
        </header>
        {selected ? (
          <div className="min-h-32 flex-1 overflow-y-auto p-4 sm:px-8 sm:py-5">
            <Button ref={back} variant="ghost" className="-ml-3 mb-4" disabled={busy} onClick={browse}>
              <ArrowLeft size={16} /> {t(attempt ? "gallery.startOver" : "common.back")}
            </Button>
            {current && <GalleryDetails template={current} />}
          </div>
        ) : (
          <>
            <div className="space-y-3 px-4 pt-4 sm:px-6">
              <label className="flex items-center gap-2 rounded-lg border border-neutral-300 px-3 py-2 focus-within:ring-2 focus-within:ring-neutral-400/60 dark:border-neutral-700">
                <Search size={16} className="text-neutral-500" />
                <input
                  ref={search}
                  type="search"
                  data-gallery-search
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("gallery.search")}
                  aria-label={t("gallery.search")}
                  className="min-w-0 flex-1 bg-transparent text-sm outline-none"
                />
              </label>
              <nav className="flex gap-1 overflow-x-auto pb-2" aria-label={t("gallery.filters")}>
                {filters.map((f) => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={f === filter}
                    data-gallery-filter={f}
                    onClick={() => setFilter(f)}
                    className="flex shrink-0 items-center gap-2 rounded-full px-3 py-1.5 text-sm hover:bg-neutral-100 focus-visible:outline-2 focus-visible:-outline-offset-2 aria-pressed:bg-neutral-900 aria-pressed:text-white dark:hover:bg-neutral-800 dark:aria-pressed:bg-white dark:aria-pressed:text-neutral-900"
                  >
                    {t(f === "builtin" ? "gallery.badge_builtin" : f === "space" ? "gallery.badge_space" : `gallery.filter_${f}`)}
                    <span className="text-xs tabular-nums opacity-75">{results.filter((tpl) => galleryMatches(tpl, f)).length}</span>
                  </button>
                ))}
              </nav>
            </div>
            <div className="min-h-32 flex-1 overflow-y-auto px-4 pt-2 pb-5 sm:px-6" data-gallery-list>
              {gallery.isSuccess && !list.length && (
                <p role="status" className="py-12 text-center text-sm text-neutral-500">
                  {t("gallery.noResults")}
                </p>
              )}
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {list.map((tpl) => (
                  <li className="min-w-0" key={tpl.id}>
                    <GalleryCard template={tpl} onOpen={() => setSelected(tpl.id)} />
                  </li>
                ))}
              </ul>
            </div>
          </>
        )}
        {gallery.isPending && (
          <p role="status" className="px-5 py-3 text-sm">
            {t("common.loading")}
          </p>
        )}
        {(warning || selected) && (
          <footer className="flex max-h-[45%] flex-wrap items-center justify-end gap-3 overflow-y-auto border-t border-neutral-200 px-4 py-3 sm:px-6 dark:border-neutral-800">
            {(warning || error || attempt) && !busy && (
              <p role="alert" className="mr-auto flex-1 basis-64 text-sm text-amber-800 dark:text-amber-300">
                {warning || error || t("gallery.uncertain")}
              </p>
            )}
            {cannotLoad ? (
              <Button
                variant="ghost"
                onClick={() => {
                  void gallery.refetch();
                  void spaces.refetch();
                }}
              >
                {t("gallery.retry")}
              </Button>
            ) : (
              current && (
                <Button onClick={() => void submit()} disabled={!allowed || busy} data-gallery-use>
                  <LayoutTemplate size={16} /> {t(busy ? "gallery.using" : attempt ? "gallery.retry" : "gallery.use")}
                </Button>
              )
            )}
          </footer>
        )}
      </div>
    </dialog>
  );
}

function Badge({ template }: { template: GalleryTemplate }) {
  const personal = template.category === "personal";
  const tint = !template.category
    ? "bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
    : personal
      ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
      : "bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200";
  return (
    <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${tint}`}>
      {t(template.source === "space" ? "gallery.badge_space" : personal ? "gallery.filter_personal" : "gallery.filter_work")}
    </span>
  );
}

function GalleryCard({ template, onOpen }: { template: GalleryTemplate; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-gallery-card={template.id}
      className="group flex h-full w-full flex-col gap-2 rounded-xl border border-neutral-200 p-4 text-left transition hover:border-neutral-400 hover:shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 dark:border-neutral-700 dark:hover:border-neutral-500"
    >
      <span className="flex w-full items-center justify-between gap-2">
        <span aria-hidden className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-50 text-2xl dark:bg-neutral-800">
          {pageIcon(template.icon) ?? <FileText size={22} />}
        </span>
        <Badge template={template} />
      </span>
      <span className="flex w-full items-center justify-between gap-1 font-semibold">
        <span className="line-clamp-2 break-words">{pageTitle(template.name)}</span>
        <ChevronRight className="shrink-0 text-neutral-400 transition-transform motion-safe:group-hover:translate-x-0.5" size={16} />
      </span>
      {template.description && <span className="line-clamp-3 text-sm text-neutral-600 dark:text-neutral-300">{template.description}</span>}
      {!!template.contents.length && (
        <span className="mt-auto flex w-full flex-wrap gap-1 pt-1">
          {template.contents.slice(0, 3).map((child, i) => (
            <span
              key={i}
              className="flex max-w-full items-center gap-1 rounded bg-neutral-100 px-1.5 py-1 text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
            >
              {child.kind === "database" ? <Database className="shrink-0" size={12} /> : <FileText className="shrink-0" size={12} />}
              <span className="truncate">{pageTitle(child.title)}</span>
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

function GalleryDetails({ template }: { template: GalleryTemplate }) {
  return (
    <article data-gallery-details={template.id} className="mx-auto max-w-2xl py-3">
      <div className="flex items-start gap-4">
        <span aria-hidden className="grid size-14 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-100 text-3xl dark:bg-neutral-800">
          {pageIcon(template.icon) ?? <FileText size={28} />}
        </span>
        <div className="min-w-0">
          <Badge template={template} />
          <h3 className="mt-2 text-2xl font-semibold break-words">{pageTitle(template.name)}</h3>
        </div>
      </div>
      {template.description && <p className="mt-4 text-neutral-600 dark:text-neutral-300">{template.description}</p>}
      <h4 className="mt-7 mb-3 text-sm font-medium">{t("gallery.contents")}</h4>
      {!template.contents.length ? (
        <p className="text-sm text-neutral-600 dark:text-neutral-300">{t(template.source === "space" ? "gallery.spaceHelp" : "gallery.contentsEmpty")}</p>
      ) : (
        <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 text-sm dark:divide-neutral-700 dark:border-neutral-700">
          {template.contents.map((child, i) => (
            <li key={i} className="flex flex-wrap items-center gap-2.5 px-4 py-3">
              <span aria-hidden>{pageIcon(child.icon) ?? (child.kind === "database" ? <Database size={16} /> : <FileText size={16} />)}</span>
              <span className="min-w-0 flex-1 basis-32 break-words">{pageTitle(child.title)}</span>
              <span className="text-xs text-neutral-600 dark:text-neutral-300">
                {child.kind === "database" ? `${t("gallery.database")} · ${t("gallery.rows", { count: child.rows ?? 0 })}` : t("gallery.page")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
