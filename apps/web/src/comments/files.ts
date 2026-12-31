import { useSyncExternalStore } from "react";
import { COMMENT_FILES_MAX, isCommentPicture, t, type CommentFile } from "@nibloft/shared";
import { api, ApiError, beginApiOperation } from "../lib/api";
import { randomId } from "../lib/browser";
import { storageChanged } from "../lib/client-policy";

/*
 * The pictures and files of the comments that are being written. A file is sent as soon as it is added; the text holds only
 * the key it has here (`commentFile` in extensions.ts). So it goes on, and is still there, when the editor goes and comes
 * back with a draft, and what is undone and done again is the same file. Files that a comment has already go by their id.
 */
export interface AddedFile {
  name: string;
  /** What a picture shows, from the moment it is added. Null for any other file. */
  picture: string | null;
  /** As the server has it. Null while it is being sent, and when that failed (`error`). */
  sent: CommentFile | null;
  error: string | null;
}

const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const files = new Map<string, AddedFile>();
/** Of those added here: where from, and what sending them comes to. */
const uploads = new Map<string, { pageId: string; file: File; control: AbortController; done: Promise<void> }>();
const listeners = new Set<() => void>();

function set(key: string, file: AddedFile | null) {
  if (file) files.set(key, file);
  else files.delete(key);
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useAddedFile = (key: string) => useSyncExternalStore(subscribe, () => files.get(key));
/** The id under which the server has it. */
export const sentId = (key: string) => files.get(key)?.sent?.id;

/** Those of a comment that is changed. */
export function knowFiles(list: CommentFile[]) {
  for (const file of list) if (!files.has(file.id)) set(file.id, { name: file.filename, picture: isCommentPicture(file) ? `${file.url}?w=640` : null, sent: file, error: null });
}

export function addFile(pageId: string, file: File): string {
  const key = randomId();
  set(key, { name: file.name, picture: isCommentPicture({ mimeType: file.type }) ? URL.createObjectURL(file) : null, sent: null, error: null });
  send(key, pageId, file);
  return key;
}

export function retryFile(key: string) {
  const [upload, file] = [uploads.get(key), files.get(key)];
  if (!upload || !file?.error) return;
  set(key, { ...file, error: null });
  send(key, upload.pageId, upload.file);
}

function send(key: string, pageId: string, file: File) {
  const control = new AbortController();
  const done = upload(pageId, file, AbortSignal.any([control.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)])).then(
    (sent) => {
      const added = files.get(key);
      // Put aside while it was on its way.
      if (!added) return removeSent(sent);
      set(key, { ...added, sent });
    },
    (e: unknown) => {
      const added = files.get(key);
      if (added) set(key, { ...added, error: e instanceof ApiError ? e.message : t(e instanceof TypeError ? "offline.unavailable" : "error.internal") });
    },
  );
  uploads.set(key, { pageId, file, control, done });
}

async function upload(pageId: string, file: File, signal: AbortSignal): Promise<CommentFile> {
  const body = new FormData();
  body.append("file", file, file.name);
  const path = `/pages/${encodeURIComponent(pageId)}/comments/files`;
  const onError = beginApiOperation(path, "POST");
  const res = await fetch(`/api${path}`, { method: "POST", body, credentials: "same-origin", redirect: "error", signal });
  const data = (await res.json().catch(() => null)) as { file?: CommentFile } | null;
  if (!res.ok) throw onError(res.status, data as never, res.headers.get("retry-after"));
  if (!data?.file?.id) throw new ApiError(502, "internal", t("error.internal"));
  void storageChanged();
  return data.file;
}

/** What can't be removed now, the server drops after a day. */
const removeSent = ({ id }: CommentFile) => void api(`/comments/files/${id}`, { method: "DELETE" }).catch(() => {});

/** Waits until all of these are sent. False if one can't be. */
export async function filesSent(keys: string[]): Promise<boolean> {
  await Promise.all(keys.map((key) => uploads.get(key)?.done));
  return keys.every((key) => !files.get(key)?.error);
}

/** Of these, those added here are forgotten, and removed from the server unless a comment has them now (`taken`, by id). */
export function forgetFiles(keys: Iterable<string>, taken: string[] = []) {
  for (const key of keys) {
    const [upload, file] = [uploads.get(key), files.get(key)];
    if (!upload) continue;
    upload.control.abort();
    uploads.delete(key);
    if (file?.picture) URL.revokeObjectURL(file.picture);
    if (file?.sent && !taken.includes(file.sent.id)) removeSent(file.sent);
    set(key, null);
  }
}

/** As many of these as a comment with `count` files can still have. */
export const thatFit = (list: File[], count: number) => list.slice(0, Math.max(0, COMMENT_FILES_MAX - count));
