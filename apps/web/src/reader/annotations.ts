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
 * instead of overwritten. A failed change is put back, with a message.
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
const held = (id: string) => pending.has(id) || staged.has(id);
/** Changes of one annotation, sent in order. */
const chains = new Map<string, Promise<unknown>>();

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

  /** Sends a change after those already on their way for the same annotation. */
  function send(
    id: string,
    previous: FileAnnotation | null,
    request: (baseRev: number) => Promise<{ annotation: FileAnnotation }>,
    failed: string,
    deleting = false,
  ) {
    pending.set(id, (pending.get(id) ?? 0) + 1);
    const run = async () => {
      try {
        const { annotation } = await request(serverRev.get(id) ?? 0);
        serverRev.set(id, annotation.rev);
        // A later change of this one is still on its way: it shows already.
        if ((pending.get(id) ?? 0) <= 1) setLocal(id, annotation.deletedAt ? null : annotation);
      } catch (e) {
        // Deleting what the server never had: done.
        if (deleting && e instanceof ApiError && e.status === 404) return;
        if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
          // Changed (or deleted) by someone else meanwhile: theirs shows.
          const current = await api<{ annotation: FileAnnotation }>(`/attachments/${attachmentId}/annotations/${id}`).catch(() => null);
          if (current) serverRev.set(id, current.annotation.rev);
          setLocal(id, current && !current.annotation.deletedAt ? current.annotation : null);
          toast({ text: t("reader.changedMeanwhile"), tone: "error" });
        } else {
          setLocal(id, previous);
          toast({ text: `${failed} ${e instanceof Error ? e.message : ""}`.trim(), tone: "error" });
        }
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
      void send(
        id,
        null,
        (baseRev) => api(url(id), { method: "PUT", body: { kind: a.kind, color: a.color, anchor: a.anchor, comment: a.comment, baseRev } }),
        t("reader.saveFailed"),
      );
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
      // Never sent: nothing to delete on the server.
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
        if (!serverRev.has(id)) return;
        return send(id, before, (baseRev) => api(`${url(id)}?baseRev=${baseRev}`, { method: "DELETE" }), t("reader.saveFailed"), true);
      }
      return send(
        id,
        before,
        (baseRev) => api(url(id), { method: "PUT", body: { kind: a.kind, color: a.color, anchor: a.anchor, comment: a.comment, baseRev } }),
        t("reader.saveFailed"),
      );
    },
  };
}

export type AnnotationStore = ReturnType<typeof annotationStore>;

/** Whether someone may change an annotation (docs/READER.md, "Who may do what"). */
export const canChange = (a: FileAnnotation, me: string | undefined, perms: { canAnnotate: boolean; canEditAll: boolean }) =>
  perms.canEditAll || (perms.canAnnotate && !!me && a.createdBy === me);
