import { useQuery } from "@tanstack/react-query";
import {
  atLeast,
  hasDocumentBody,
  normalize,
  t,
  useGalleryTemplateInput,
  type GalleryTemplate,
  type PageDetail,
  type PublicUser,
  type UseGalleryTemplateInput,
  type UseGalleryTemplateResult,
  type WorkspaceSummary,
} from "@nibloft/shared";
import { api, ApiError, apiWithSource, creationError } from "./api";
import { randomId } from "./browser";
import { keys } from "./queries";
import { useSession } from "./session";
import { sessionChanging, sessionStamp, stableSession } from "./session-change";
import { pageTitle } from "./tree";

export const canBrowse = (role?: PublicUser["role"]) => role === "member" || role === "admin";
export const writableSpace = (space: WorkspaceSummary) => space.kind === "shared" && (space.role === "owner" || space.role === "editor");

export function blankDocument(doc: { childCount: number; firstChild: { type: { name: string }; childCount: number } | null }) {
  return doc.childCount === 0 || (doc.childCount === 1 && doc.firstChild?.type.name === "paragraph" && doc.firstChild.childCount === 0);
}

/** Local prerequisites only. The server checks the full ancestry, children and live content. */
export function galleryCandidate(page: PageDetail, blank: boolean) {
  return blank && page.kind === "page" && hasDocumentBody(page) && atLeast(page.role, "editor") && !page.home && !page.template && !page.locked;
}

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

export const filters = ["all", "builtin", "work", "personal", "space"] as const;
export type GalleryFilter = (typeof filters)[number];

export function galleryMatches(tpl: GalleryTemplate, filter: GalleryFilter, query = "") {
  if (filter !== "all" && tpl.source !== filter && tpl.category !== filter) return false;
  if (!query.trim()) return true;
  const text = normalize([pageTitle(tpl.name), tpl.description, ...tpl.contents.map((c) => c.title)].join(" "));
  return normalize(query)
    .trim()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

export function availableTemplates(templates: GalleryTemplate[], target?: { id: string; breadcrumb: readonly { id: string }[] }) {
  return templates.filter((tpl) => !target || (target.id !== tpl.id && !target.breadcrumb.some((p) => p.id === tpl.id)));
}

// A gallery is personal even when two accounts can write in the same space. Verify the live
// cookie under the same lock used by sign-in, then check again before delivering a result.
export async function galleryRequest<T>(account: string, active: () => boolean, signal: AbortSignal, send: (signal: AbortSignal) => Promise<T>) {
  const stamp = sessionStamp();
  const check = () => {
    signal.throwIfAborted();
    if (!active() || sessionChanging() || sessionStamp() !== stamp) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
  };
  let result!: T;
  await stableSession(async () => {
    check();
    const session = await apiWithSource<{ user: PublicUser }>("/auth/me", signal);
    check();
    if (session.fromOffline) throw new ApiError(0, "offline", t("offline.unavailable"));
    if (session.data.user.id !== account || !canBrowse(session.data.user.role)) throw new ApiError(403, "forbidden", t("error.forbidden"));
    result = await send(signal);
    check();
  }, signal);
  check();
  return result;
}

export type GalleryAttempt = { key: string; body: UseGalleryTemplateInput; started: number };
type GalleryDestination = { pageId: string } | { workspaceId: string; parentId?: string };
const pending = new Map<string, GalleryAttempt>();
const legacySlot = (account: string, pageId?: string) => "nibloft-gallery:" + JSON.stringify([account, pageId]);
const slot = (account: string, target: GalleryDestination) =>
  "pageId" in target ? legacySlot(account, target.pageId) : "nibloft-gallery:" + JSON.stringify([account, "create", target.workspaceId, target.parentId]);
const slots = (account: string, target: GalleryDestination) =>
  "pageId" in target ? [slot(account, target)] : [slot(account, target), legacySlot(account, target.parentId ? "parent:" + target.parentId : undefined)];

/** Retain IDs and the listed locale, never page names or contents. Receipts expire after 30 days. */
export function pendingGallery(account: string, target?: GalleryDestination): GalleryAttempt | undefined {
  if (!target) return;
  for (const name of slots(account, target)) {
    const saved = readAttempt(name);
    if (saved && slot(account, saved.body) === slot(account, target)) return saved;
  }
}

function readAttempt(name: string): GalleryAttempt | undefined {
  try {
    const saved = pending.get(name) ?? JSON.parse(sessionStorage.getItem(name) ?? "null");
    if (!saved || typeof saved.key !== "string" || !/^[0-9a-f-]{36}$/.test(saved.key) || !(saved.started > Date.now() - 30 * 86400000)) return;
    const body = useGalleryTemplateInput.parse(saved.body);
    if (body.locale) return saved;
  } catch {
    // Invalid or unavailable browser storage.
  }
}

export function startGallery(account: string, body: UseGalleryTemplateInput): GalleryAttempt {
  const previous = pendingGallery(account, body);
  if (previous) {
    if (previous.body.id === body.id) return previous;
    throw new ApiError(409, "idempotency_key_reused", t("gallery.conflict"));
  }
  const attempt = { key: randomId(), started: Date.now(), body };
  const name = slot(account, body);
  pending.set(name, attempt);
  try {
    sessionStorage.setItem(name, JSON.stringify(attempt));
  } catch {
    // The tab's in-memory copy still supports closing and reopening the dialog.
  }
  return attempt;
}

export function forgetGallery(account: string, attempt: GalleryAttempt) {
  for (const name of slots(account, attempt.body)) {
    if (readAttempt(name)?.key !== attempt.key) continue;
    pending.delete(name);
    try {
      sessionStorage.removeItem(name);
    } catch {
      // Storage may be unavailable.
    }
  }
}

export async function applyGallery(attempt: GalleryAttempt, signal: AbortSignal) {
  const result = await api<UseGalleryTemplateResult>("/gallery/use", { method: "POST", idempotencyKey: attempt.key, body: attempt.body, signal });
  if (!result?.pageId || typeof result.pageId !== "string" || ("pageId" in attempt.body && result.pageId !== attempt.body.pageId)) {
    throw new Error(t("gallery.uncertain"));
  }
  return result.pageId;
}

export function galleryError(error: unknown) {
  if (!(error instanceof ApiError) || !error.status || error.status >= 500 || error.status === 408 || error.status === 429)
    return { retry: true, message: t("gallery.uncertain") };
  if (error.code === "document_loading") return { retry: true, message: t("contentAdmin.documentLoading") };
  if ([401, 403, 404].includes(error.status)) return { retry: false, message: t("gallery.unavailable") };
  if (error.code === "page_not_empty") return { retry: false, message: t("gallery.notEmpty") };
  if (error.status === 423) return { retry: false, message: t("error.pageLocked") };
  if (error.code === "bad_template" || error.code === "invalid_input") return { retry: false, message: t("error.badTemplate") };
  if (error.code === "idempotency_key_reused") return { retry: false, message: t("gallery.conflict") };
  return { retry: false, message: creationError(error).message };
}
