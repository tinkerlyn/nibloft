import { useMemo, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  anchorFirstPage,
  t,
  type AnnotationAnchor,
  type AnnotationColor,
  type AnnotationKind,
  type AnnotationsResponse,
  type FileAnnotation,
} from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import { readerKeys } from "../lib/reader";
import { randomId } from "../lib/browser";
import { toast } from "../components/Toasts";

/**
 * The annotations of a file, as the reader shows them. Read once, then only what changed (`?since=`), when the server
 * says they changed (lib/live.ts) or the window comes back. Changes show at once and are sent behind: one after the
 * other for an annotation, each with the rev it was made on, so that someone else's change meanwhile is noticed (409)
 * instead of overwritten. A change the server refuses for any other reason (or can't be reached for) is not thrown
 * away: it stays on screen, marked as not saved, until the person saves it again or discards it.
 */
export interface AnnotationSet {
  byId: Map<string, FileAnnotation>;
  cursor: string | null;
}

/** Annotations with changes not yet answered by the server: what the server says meanwhile doesn't replace them. */
const pending = new Map<string, number>();
/** The rev the server last gave each annotation: the base of the next change. */
const serverRev = new Map<string, number>();
/** Annotations changed here and not sent yet (ink while drawing): the server's copy doesn't replace them either. */
const staged = new Set<string>();
const held = (id: string) => pending.has(id) || staged.has(id) || unsaved.has(id);
/** Changes of one annotation, sent in order. */
const chains = new Map<string, Promise<unknown>>();

/**
 * An annotation (or a change of one) that the server didn't take, and that is shown anyway: marked as not saved until
 * it is saved again or discarded. It exists on this screen only: a reload or leaving the file loses it.
 */
export interface UnsavedAnnotation {
  id: string;
  attachmentId: string;
  /** Why, in words for the person. */
  message: string;
  /** The server has this annotation already (a change of it wasn't saved); otherwise it is a new one. */
  existing: boolean;
  /** The rev the change was made on: a new try is checked against it, so that someone else's change is noticed. */
  baseRev: number;
  /** The server's version before the change (what "discard" goes back to), when it is known. */
  previous: FileAnnotation | null;
  /** A new try may keep the id: the refusal wasn't about the id, and the first try may even have arrived. */
  sameId: boolean;
  /** A new try is on its way. */
  busy: boolean;
}
const unsaved = new Map<string, UnsavedAnnotation>();
let unsavedList: UnsavedAnnotation[] = [];
const unsavedListeners = new Set<() => void>();
function setUnsaved(id: string, entry: UnsavedAnnotation | null) {
  if (entry) unsaved.set(id, entry);
  else if (!unsaved.delete(id)) return;
  unsavedList = [...unsaved.values()];
  unsavedListeners.forEach((l) => l());
}
const subscribeUnsaved = (l: () => void) => (unsavedListeners.add(l), () => void unsavedListeners.delete(l));

/** What of a file's annotations isn't saved. */
export const unsavedOf = (attachmentId: string) => unsavedList.filter((u) => u.attachmentId === attachmentId);
export function useUnsaved(attachmentId: string) {
  const all = useSyncExternalStore(subscribeUnsaved, () => unsavedList);
  return useMemo(() => all.filter((u) => u.attachmentId === attachmentId), [all, attachmentId]);
}

/** Why a request was refused, in words: the server's own message when it has one. */
function refusal(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 413) return t("reader.refusedTooLarge");
    if (e.status === 429) return t("reader.refusedTooMany");
    return e.message;
  }
  return e instanceof Error ? e.message : "";
}

async function fetchAnnotations(qc: QueryClient, attachmentId: string): Promise<AnnotationSet> {
  const key = readerKeys.annotations(attachmentId);
  const before = qc.getQueryData<AnnotationSet>(key);
  const since = before?.cursor ? `?since=${encodeURIComponent(before.cursor)}` : "";
  const res = await api<AnnotationsResponse>(`/attachments/${attachmentId}/annotations${since}`);
  // Merged into what is there now: local changes may have been made while waiting.
  const now = qc.getQueryData<AnnotationSet>(key) ?? before;
  const byId = new Map(res.full ? [] : (now?.byId ?? []));
  if (res.full && now) for (const [id, a] of now.byId) if (held(id)) byId.set(id, a);
  for (const a of res.annotations) {
    serverRev.set(a.id, a.rev);
    if (held(a.id) && (now?.byId.has(a.id) || staged.has(a.id))) continue;
    byId.set(a.id, a);
  }
  for (const id of res.deleted) {
    serverRev.delete(id);
    if (!held(id)) byId.delete(id);
  }
  return { byId, cursor: res.cursor };
}

export function useAnnotations(attachmentId: string) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: readerKeys.annotations(attachmentId),
    queryFn: () => fetchAnnotations(qc, attachmentId),
    staleTime: 30_000,
  });
}

export interface Author {
  id: string;
  name: string;
}

export type AnnotationDraft = { kind: AnnotationKind; color: AnnotationColor; anchor: AnnotationAnchor; comment?: string | null; id?: string };

/** What the reader does to annotations: each change shows at once, and is sent. */
export function annotationStore(qc: QueryClient, attachmentId: string, me: Author) {
  const key = readerKeys.annotations(attachmentId);
  const get = (id: string) => qc.getQueryData<AnnotationSet>(key)?.byId.get(id) ?? null;
  const setLocal = (id: string, a: FileAnnotation | null) =>
    qc.setQueryData<AnnotationSet>(key, (s) => {
      const byId = new Map(s?.byId ?? []);
      if (a) byId.set(id, a);
      else byId.delete(id);
      return { byId, cursor: s?.cursor ?? null };
    });

  /** The server's copy of an annotation: its answer, "missing" (404), or "unreachable" (anything else went wrong). */
  const fetchOne = (id: string) =>
    api<{ annotation: FileAnnotation }>(`/attachments/${attachmentId}/annotations/${id}`).catch((e: unknown) =>
      e instanceof ApiError && e.status === 404 ? ("missing" as const) : ("unreachable" as const),
    );

  /**
   * Sends a change after those already on their way for the same annotation.
   *
   * What happens to a change the server doesn't take:
   * - The annotation was changed or deleted by someone else meanwhile (409 or 404, and the server's copy says so): theirs shows.
   * - Anything else, a new annotation refused or a change that can't be saved (a limit, a lost right, a server error, no
   *   network, or a 409 or 404 that isn't about someone else's change): the person's version stays on screen, marked
   *   as not saved. Changes made to it meanwhile are not sent behind it: they are in what is shown, and go with the next try.
   * - A deletion that fails is undone, with the message (deleting what the server never had is done).
   */
  function send(
    id: string,
    previous: FileAnnotation | null,
    request: (baseRev: number) => Promise<{ annotation: FileAnnotation }>,
    failed: string,
    deleting = false,
    retrying = false,
  ) {
    pending.set(id, (pending.get(id) ?? 0) + 1);
    const run = async () => {
      const mark = unsaved.get(id);
      const existed = retrying ? !!mark?.existing : serverRev.has(id);
      const baseRev = retrying ? (mark?.baseRev ?? 0) : (serverRev.get(id) ?? 0);
      try {
        // Behind a change that wasn't saved: what is shown goes with the next try. A try discarded meanwhile isn't made.
        if (retrying ? !mark : mark) return;
        const { annotation } = await request(baseRev);
        serverRev.set(id, annotation.rev);
        setUnsaved(id, null);
        // A later change of this one is still on its way: it shows already.
        if ((pending.get(id) ?? 0) <= 1) setLocal(id, annotation.deletedAt ? null : annotation);
      } catch (e) {
        // Deleting what the server never had: done.
        if (deleting && e instanceof ApiError && e.status === 404) return;
        const status = e instanceof ApiError ? e.status : 0;
        if (status === 409 || status === 404) {
          const found = await fetchOne(id);
          if (found !== "unreachable") {
            const theirs = found === "missing" || found.annotation.deletedAt ? null : found.annotation;
            // Someone else's change, or deletion, of an annotation the server has (or had): theirs shows.
            if (theirs || existed) {
              if (found !== "missing") serverRev.set(id, found.annotation.rev);
              setUnsaved(id, null);
              setLocal(id, theirs);
              toast({ text: t("reader.changedMeanwhile"), tone: "error" });
              return;
            }
          }
        }
        const message = refusal(e);
        if (deleting) {
          setLocal(id, previous);
          toast({ text: `${failed} ${message}`.trim(), tone: "error" });
          return;
        }
        setUnsaved(id, null);
        // Deleted here meanwhile: nothing to keep.
        if (!get(id)) return;
        setUnsaved(id, {
          id,
          attachmentId,
          message,
          existing: existed,
          baseRev,
          previous: mark?.previous ?? (existed ? previous : null),
          // An id the server refuses (in use, deleted) needs a new one.
          sameId: status !== 409 && status !== 404,
          busy: false,
        });
        toast({ text: `${failed} ${message}`.trim(), tone: "error" });
      } finally {
        const n = (pending.get(id) ?? 1) - 1;
        if (n > 0) pending.set(id, n);
        else pending.delete(id);
      }
    };
    const next = (chains.get(id) ?? Promise.resolve()).then(run);
    chains.set(id, next);
    void next.finally(() => chains.get(id) === next && chains.delete(id));
    return next;
  }

  /** The whole annotation, as the server takes it (creates or replaces). */
  const put = (id: string, a: FileAnnotation, baseRev: number) =>
    api<{ annotation: FileAnnotation }>(`/attachments/${attachmentId}/annotations/${id}`, {
      method: "PUT",
      body: { kind: a.kind, color: a.color, anchor: a.anchor, comment: a.comment, baseRev },
    });

  const url = (id: string) => `/attachments/${attachmentId}/annotations/${id}`;

  return {
    get,
    /** Makes a new annotation; its id is made here, as the protocol wants (docs/READER.md). */
    create(draft: AnnotationDraft): FileAnnotation {
      const id = draft.id ?? randomId();
      const now = new Date().toISOString();
      const a: FileAnnotation = {
        id,
        attachmentId,
        kind: draft.kind,
        color: draft.color,
        page: anchorFirstPage(draft.anchor),
        anchor: draft.anchor,
        comment: draft.comment ?? null,
        fileSha: null,
        rev: 0,
        createdBy: me.id,
        createdByName: me.name,
        updatedBy: me.id,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      setLocal(id, a);
      void send(id, null, (baseRev) => put(id, a, baseRev), t("reader.saveFailed"));
      return a;
    },
    update(id: string, change: { color?: AnnotationColor; comment?: string | null; anchor?: AnnotationAnchor }) {
      const before = get(id);
      if (!before) return;
      setLocal(id, { ...before, ...change, updatedAt: new Date().toISOString(), updatedBy: me.id } as FileAnnotation);
      return send(id, before, (baseRev) => api(url(id), { method: "PATCH", body: { ...change, baseRev } }), t("reader.saveFailed"));
    },
    remove(id: string) {
      const before = get(id);
      if (!before) return;
      setLocal(id, null);
      setUnsaved(id, null);
      // Never sent, or never taken: nothing to delete on the server.
      if (!serverRev.has(id) && !pending.has(id)) return;
      return send(id, before, (baseRev) => api(`${url(id)}?baseRev=${baseRev}`, { method: "DELETE" }), t("reader.deleteFailed"), true);
    },
    /** Shown at once, sent later by `flush` (ink, while drawing). */
    stage(id: string, a: FileAnnotation | null) {
      staged.add(id);
      setLocal(id, a);
    },
    /** Sends the annotation as it is now: created or replaced, or deleted when it is gone. */
    flush(id: string, before: FileAnnotation | null) {
      staged.delete(id);
      const a = get(id);
      if (!a) {
        setUnsaved(id, null);
        if (!serverRev.has(id)) return;
        return send(id, before, (baseRev) => api(`${url(id)}?baseRev=${baseRev}`, { method: "DELETE" }), t("reader.saveFailed"), true);
      }
      return send(id, before, (baseRev) => put(id, a, baseRev), t("reader.saveFailed"));
    },
    /**
     * Tries again to save what wasn't saved. A new annotation whose id the server refused gets a new one (and starts
     * again from revision 0); one that merely couldn't be saved keeps its id, so that a first try that did arrive
     * isn't saved twice. A change of an annotation the server has is sent on the rev it was made on.
     */
    retry(id: string) {
      const mark = unsaved.get(id);
      const a = get(id);
      if (!mark || mark.busy) return;
      if (!a) return setUnsaved(id, null);
      const nextId = mark.existing || mark.sameId ? id : randomId();
      if (nextId !== id) {
        setUnsaved(id, null);
        setLocal(id, null);
        setLocal(nextId, { ...a, id: nextId, rev: 0 });
      }
      setUnsaved(nextId, { ...mark, id: nextId, baseRev: nextId === id ? mark.baseRev : 0, busy: true });
      // The annotation as it is when the request goes out: changes made while waiting are in it.
      return send(
        nextId,
        mark.previous,
        (baseRev) => {
          const now = get(nextId);
          if (!now) throw new Error("");
          return put(nextId, now, baseRev);
        },
        t("reader.saveFailed"),
        false,
        true,
      );
    },
    /** Gives up what wasn't saved: a new annotation goes, a change of one goes back to the server's version. */
    discard(id: string) {
      const mark = unsaved.get(id);
      if (!mark) return;
      setUnsaved(id, null);
      if (!mark.existing) return setLocal(id, null);
      if (mark.previous) return setLocal(id, mark.previous);
      // The version before isn't known: the server's is asked for.
      void fetchOne(id).then((found) => {
        if (found === "unreachable") return;
        if (found !== "missing") serverRev.set(id, found.annotation.rev);
        if (!held(id)) setLocal(id, found === "missing" || found.annotation.deletedAt ? null : found.annotation);
      });
    },
  };
}

export type AnnotationStore = ReturnType<typeof annotationStore>;

/** Whether someone may change an annotation (docs/READER.md, "Who may do what"). */
export const canChange = (a: FileAnnotation, me: string | undefined, perms: { canAnnotate: boolean; canEditAll: boolean }) =>
  perms.canEditAll || (perms.canAnnotate && !!me && a.createdBy === me);
