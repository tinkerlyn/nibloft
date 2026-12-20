import { infiniteQueryOptions, useInfiniteQuery, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { ApiError } from "../lib/api";
import { getSessionUser } from "../lib/session";
import { sessionChanging, sessionStamp, stableSession } from "../lib/session-change";

export const feedbackApi = "/api/feedback/v1";
const part = encodeURIComponent;
export const postEndpoint = (id: string) => `/posts/${part(id)}`;
export const notificationEndpoint = (id: string) => `/notifications/${part(id)}`;

export interface Label {
  id: string;
  name: string;
  slug: string;
}
export interface Status extends Label {
  color: string | null;
}
export interface Post {
  id: string;
  title: string;
  body: string;
  board: Label;
  status: Status | null;
  voteCount: number;
  commentCount: number;
  createdAt: string;
  updatedAt: string;
  eta: string | null;
  commentsLocked: boolean;
  tags: Label[];
  authorName: string | null;
}
export interface Comment {
  id: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  authorName: string | null;
}
export interface PostState {
  voted: boolean;
  following: boolean;
  voteCount: number;
}
export interface Attachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
}
export interface Submission {
  id: string;
  kind: "feature" | "bug";
  title: string;
  body: string;
  state: "pending" | "published" | "closed";
  postId: string | null;
  createdAt: string;
  attachments: Attachment[];
  deliveryPending: boolean;
}
export interface Notification {
  id: string;
  kind: "comment" | "status";
  postId: string;
  title: string;
  read: boolean;
  createdAt: string;
}
export interface Preferences {
  comments: boolean;
  status: boolean;
}
export interface FeedbackSession {
  enabled: boolean;
  signedIn: boolean;
  canParticipate: boolean;
  signInUrl: string;
  sessionBinding: string | null;
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
export interface BoardPage extends Page<Post> {
  boards: Label[];
  statuses: Status[];
  tags: Label[];
}
export interface Roadmap {
  columns: { id: string; name: string; items: Post[] }[];
}
export type CommentResult = { state: "pending"; id: string } | { state: "published"; comment: Comment };

export function feedbackParams(values: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
  return params.size ? `?${params}` : "";
}

let limitedUntil = 0;
const unavailableUntil = new Map<string, number>();

function retryAfter(response: Response, fallback: number) {
  const after = response.headers.get("Retry-After");
  const now = Date.now();
  const time = after && /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after ?? "");
  return Number.isFinite(time) ? Math.max(now, time) : now + fallback;
}

export function feedbackAccessDenied(error: unknown) {
  return error instanceof ApiError && ([401, 403, 404].includes(error.status) || error.code === "feedback_session_changed");
}

interface FeedbackRequestOptions {
  signal?: AbortSignal;
  method?: string;
  body?: unknown;
  key?: string;
  binding?: string;
  expectedAccount?: string;
  responseType?: "blob";
}

export interface FeedbackAccess {
  account: string;
  binding: string;
  stamp: string;
  onChanged: () => void;
}

export const FeedbackAccessContext = createContext<FeedbackAccess | null>(null);

/** Use the verified session that opened the account view, including every part of an upload. */
export async function feedbackAccountRequest<T>(access: FeedbackAccess | null, path: string, options: FeedbackRequestOptions = {}): Promise<T> {
  if (!access) throw new ApiError(401, "sign_in_required", "");
  const signal = options.signal ?? new AbortController().signal;
  const { account, binding, stamp, onChanged } = access;
  const check = () => {
    signal.throwIfAborted();
    if (getSessionUser()?.id !== account || sessionChanging() || sessionStamp() !== stamp) {
      throw new ApiError(409, "feedback_session_changed", "");
    }
  };
  let result!: T;
  try {
    await stableSession(async () => {
      check();
      result = await feedbackRequest<T>(path, { ...options, signal, binding });
      check();
    }, signal);
    check();
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.code === "feedback_session_changed")) onChanged();
    throw error;
  }
  return result;
}

export async function feedbackRequest<T>(path: string, options: FeedbackRequestOptions = {}): Promise<T> {
  const { signal, method = "GET", body, key, binding, expectedAccount, responseType } = options;
  if (Date.now() < limitedUntil) throw new ApiError(429, "too_many_requests", "");
  const until = unavailableUntil.get(path);
  if (until && Date.now() < until) throw new ApiError(503, "feedback_unavailable", "");
  unavailableUntil.delete(path);
  const headers = new Headers();
  if (method !== "GET") headers.set("X-Nibloft-Feedback", "1");
  if (key) headers.set("Idempotency-Key", key);
  if (binding) headers.set("X-Feedback-Session", binding);
  if (expectedAccount) headers.set("X-Feedback-Account", expectedAccount);
  const isForm = body instanceof FormData;
  if (body !== undefined && !isForm) headers.set("Content-Type", "application/json");
  let response: Response;
  try {
    response = await fetch(feedbackApi + path, {
      method,
      signal,
      headers,
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      body: isForm ? body : body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, "offline", "");
  }
  if (response.status === 204) return undefined as T;
  if (responseType === "blob" && response.ok && !response.headers.has("x-nibloft-offline")) return await response.blob() as T;
  const data = await response.json().catch(() => null);
  if (response.status === 429) {
    limitedUntil = retryAfter(response, 1000);
    throw new ApiError(429, "too_many_requests", "");
  }
  if (response.status === 503 && response.headers.has("Retry-After")) {
    // Bound the cooldown cache when many different items are requested during an outage.
    if (unavailableUntil.size >= 100) unavailableUntil.clear();
    unavailableUntil.set(path, retryAfter(response, 0));
  }
  if (!response.ok || !data || response.headers.has("x-nibloft-offline")) {
    throw new ApiError(response.ok ? 503 : response.status, data?.error ?? "feedback_unavailable", "");
  }
  return data as T;
}

export const feedbackKey = (account: string | null, path?: string) => (path === undefined ? ["feedback", account] : ["feedback", account, path]);

export function useFeedbackQuery<T>(account: string | null, path: string, enabled = true) {
  const access = useContext(FeedbackAccessContext);
  return useQuery({
    queryKey: feedbackKey(account, path),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) =>
      account && /^\/(?:posts\/[^/]+\/state|submissions(?:\/|$)|preferences$)/.test(path)
        ? feedbackAccountRequest<T>(access, path, { signal })
        : feedbackRequest<T>(path, { signal }),
  });
}

class InvalidFeedbackContinuation extends ApiError {
  constructor(error: ApiError) {
    super(error.status, error.code, error.message);
  }
}

export function feedbackPagesOptions<T extends Page<unknown>>(
  account: string | null,
  endpoint: string,
  filters: Record<string, string>,
  enabled: boolean,
  access: FeedbackAccess | null,
) {
  return infiniteQueryOptions({
    queryKey: feedbackKey(account, endpoint + feedbackParams(filters)),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true,
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }) => {
      const path = endpoint + feedbackParams({ ...filters, cursor: pageParam });
      try {
        return account && ["/submissions", "/following", "/notifications"].includes(endpoint)
          ? await feedbackAccountRequest<T>(access, path, { signal })
          : await feedbackRequest<T>(path, { signal });
      } catch (error) {
        if (pageParam && error instanceof ApiError && error.status === 400 && error.code === "invalid_input") {
          throw new InvalidFeedbackContinuation(error);
        }
        throw error;
      }
    },
    getNextPageParam: ({ nextCursor }) => nextCursor || undefined,
  });
}

export function retryFeedbackPages(
  client: QueryClient,
  queryKey: ReturnType<typeof feedbackKey>,
  query: { error: unknown; isFetchNextPageError: boolean; fetchNextPage: () => Promise<unknown>; refetch: () => Promise<unknown> },
) {
  if (query.error instanceof InvalidFeedbackContinuation) {
    // Drop the old traversal so TanStack fetches only the initial page for these filters.
    return client.resetQueries({ queryKey, exact: true });
  }
  return query.isFetchNextPageError ? query.fetchNextPage() : query.refetch();
}

export function useFeedbackPages<T extends Page<unknown>>(account: string | null, endpoint: string, filters: Record<string, string> = {}, enabled = true) {
  const access = useContext(FeedbackAccessContext);
  const client = useQueryClient();
  const options = feedbackPagesOptions<T>(account, endpoint, filters, enabled, access);
  const query = useInfiniteQuery(options);
  return { ...query, retry: () => retryFeedbackPages(client, options.queryKey, query) };
}

export function useFeedbackSession(account: string | null, stamp?: string) {
  return useQuery({
    queryKey: [...feedbackKey(account, "/session"), stamp ?? null],
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) => feedbackRequest<FeedbackSession>("/session", {
      signal,
      expectedAccount: stamp !== undefined ? account ?? undefined : undefined,
    }),
  });
}

export function discussionItems(pages: readonly Page<Comment>[] | undefined, failed: boolean): Comment[] {
  if (failed || !pages) return [];
  const comments = new Map<string, Comment>();
  for (const page of pages) {
    for (const comment of page.items) comments.set(comment.id, comment);
  }
  return [...comments.values()];
}

export const feedbackReturnPath = (returnTo: string) => `/feedback/return${feedbackParams({ returnTo })}`;

export type FeedbackBase = "/feedback" | "/roadmap";

export function feedbackItemPath(base: FeedbackBase, id: string) {
  return `${base}/${part(id)}`;
}

/** Files are uploaded only while submitting a private report and delivered only through the owner-checked endpoint. */
export const feedbackFileTypes = ["image/png", "image/jpeg", "image/webp"];
export const feedbackFileBytes = 5 * 1024 * 1024;
export const feedbackFileLimit = 3;
export const validFeedbackFile = (file: File) => feedbackFileTypes.includes(file.type) && file.size > 0 && file.size <= feedbackFileBytes;

export function uploadFeedbackFile(access: FeedbackAccess | null, file: File, signal?: AbortSignal) {
  const body = new FormData();
  body.set("file", file);
  return feedbackAccountRequest<{ attachment: Attachment }>(access, "/attachments", { method: "POST", body, signal });
}

export function downloadFeedbackFile(access: FeedbackAccess | null, id: string) {
  return feedbackAccountRequest<Blob>(access, `/attachments/${part(id)}`, { responseType: "blob" });
}
