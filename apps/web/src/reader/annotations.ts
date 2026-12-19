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

type Change = { color?: AnnotationColor; comment?: string | null; anchor?: AnnotationAnchor };
/** What a request asked the server to make of an annotation: the fields of a PUT, or those of a PATCH. */
type Sent = Partial<Pick<FileAnnotation, "kind" | "color" | "comment" | "anchor">>;

/**
 * Requests whose answer never came (no network, a timeout, a proxy that gave up) and that may have been saved anyway,
 * all made on the same rev. When a later request on that rev is refused because the server is one rev further, and that
 * rev is this person's and holds what one of these asked for, it was that request arriving: not someone else's change.
 *
 * The rule: remembered requests are what this screen last had from the server for that annotation, so they are the
 * base of its next change and tell their own arrival from someone else's change. They are forgotten as soon as the
 * screen shows a version the server confirmed instead (a write's answer, a refusal looked into, which also keeps the
 * person's version beside, the version Discard asks for, or the list or a live event bringing a version or deletion of
 * something nothing here holds), and on Discard, unless it goes back to the very rev they were made on.
 */
const lost = new Map<string, { baseRev: number; sent: Sent[] }>();

/** Numbers the changes as they are queued, so that those queued before a given moment can be told apart. */
let queued = 0;
/**
 * Annotations whose person's version was kept beside someone else's: the changes queued for them until then are in the
 * kept copy (they showed on screen before it was made), and are not sent on the original, which is now theirs.
 */
const keptUntil = new Map<string, number>();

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
  /**
   * How a new try sends it: the whole annotation (PUT), or, for changes of a saved annotation made only of field
   * changes, those fields (PATCH), as they were first sent, so that the server checks it the same way.
   */
  patch: Change | null;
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
    // No answer: the server may have saved it or not (a proxy timing out looks the same as no network).
    if (e.status === 0) return t("reader.notReached");
    if (e.status === 413) return t("reader.refusedTooLarge");
    if (e.status === 429) return t("reader.refusedTooMany");
    if (e.code === "target_deleted" || e.code === "id_in_use") return t("reader.refusedId");
    return e.message;
  }
  return e instanceof Error ? e.message : "";
}

/** The same JSON value, whatever the order of the keys. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Whether the server's copy holds what a request asked for (the server keeps an empty comment as none). */
const holds = (a: FileAnnotation, sent: Sent) =>
  (Object.keys(sent) as (keyof Sent)[]).every((k) => (k === "comment" ? (a.comment || null) === (sent.comment || null) : sameValue(a[k], sent[k])));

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
    // What "discard" goes back to follows the server: this list won't bring this version again.
    const mark = unsaved.get(a.id);
    if (mark?.existing) setUnsaved(a.id, { ...mark, previous: a });
    if (held(a.id) && (now?.byId.has(a.id) || staged.has(a.id))) continue;
    // Shown now, as the server has it: the next change is made on it.
    if (!held(a.id)) lost.delete(a.id);
    byId.set(a.id, a);
  }
  for (const id of res.deleted) {
    serverRev.delete(id);
    const mark = unsaved.get(id);
    if (mark?.existing) setUnsaved(id, { ...mark, previous: null });
    if (held(id)) continue;
    lost.delete(id);
    byId.delete(id);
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

/**
 * A change to send: the whole annotation (as it was when the change was made, or, for a new try, as it is when the
 * request goes out), some fields, or a deletion.
 */
type Op = { kind: "put"; body: FileAnnotation | (() => FileAnnotation | null) } | { kind: "patch"; change: Change } | { kind: "delete" };

interface SendOptions {
  /** A new try of what wasn't saved. */
  retrying?: boolean;
  /** For a deletion: the mark it had, put back with it if the deletion fails. */
  restore?: UnsavedAnnotation;
  /** For a deletion: the text of a mark put back with it. */
  failedMark?: (reason: string) => string;
}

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

  const url = (id: string) => `/attachments/${attachmentId}/annotations/${id}`;

  /** The server's copy of an annotation: its answer, "missing" (404), or "unreachable" (anything else went wrong). */
  const fetchOne = (id: string) =>
    api<{ annotation: FileAnnotation }>(url(id)).catch((e: unknown) =>
      e instanceof ApiError && e.status === 404 ? ("missing" as const) : ("unreachable" as const),
    );

  /** Whether the server's copy is one of this person's own requests on `baseRev` that got no answer, arrived. */
  const ownLostRequest = (id: string, a: FileAnnotation, baseRev: number) => {
    const l = lost.get(id);
    return !!l && l.baseRev === baseRev && a.rev === baseRev + 1 && a.updatedBy === me.id && !a.deletedAt && l.sent.some((s) => holds(a, s));
  };

  /**
   * Sends a change after those already on their way for the same annotation.
   *
   * What happens to a change the server doesn't take:
   * - The server is one rev further with what an earlier request of this person asked for (its answer was lost): that
   *   request arrived. The change is sent again on that rev.
   * - The annotation was changed or deleted by someone else meanwhile (409 or 404, and the server's copy says so): theirs
   *   shows. When that is found by a new try of something not saved, the person's version is kept beside theirs, as a
   *   new annotation not saved, so that nothing they made goes without them seeing it.
   * - Anything else, a new annotation refused or a change that can't be saved (a limit, a lost right, a server error, no
   *   answer, or a 409 or 404 that isn't about someone else's change): the person's version stays on screen, marked as
   *   not saved. Changes made to it meanwhile are not sent behind it: they are in what is shown, and go with the next try.
   * - A deletion that fails is undone, with the message and the mark it had (deleting what the server never had is done).
   */
  function send(id: string, previous: FileAnnotation | null, op: Op, failed: string, options: SendOptions = {}) {
    const { retrying = false, restore } = options;
    const deleting = op.kind === "delete";
    pending.set(id, (pending.get(id) ?? 0) + 1);
    const ticket = ++queued;
    const run = async () => {
      // Already in the copy kept beside someone else's version: sending it would overwrite theirs.
      if (!deleting && (keptUntil.get(id) ?? 0) >= ticket) return;
      const mark = unsaved.get(id);
      // Behind a change that wasn't saved: what is shown goes with the next try. A try discarded meanwhile isn't made.
      if (retrying ? !mark : mark) {
        if (mark && !retrying) absorb(mark, op);
        return;
      }
      // The base is the last rev this screen knows the server took from it: an unsaved mark's, or that of requests that
      // got no answer. Never a rev the list brought meanwhile for something not saved, which may be someone else's.
      const own = retrying ? mark : restore;
      const unanswered = lost.get(id);
      let existed = own ? own.existing : unanswered ? unanswered.baseRev > 0 : serverRev.has(id);
      let baseRev = own ? own.baseRev : unanswered ? unanswered.baseRev : (serverRev.get(id) ?? 0);
      let known = mark?.previous ?? restore?.previous ?? (existed ? previous : null);
      let adopted = false;
      for (;;) {
        const body = op.kind === "put" ? (typeof op.body === "function" ? op.body() : op.body) : null;
        // Deleted here before it went out: nothing to send (the deletion follows).
        if (op.kind === "put" && !body) return;
        const sent: Sent | null = body
          ? { kind: body.kind, color: body.color, comment: body.comment, anchor: body.anchor }
          : op.kind === "patch"
            ? op.change
            : null;
        try {
          const { annotation } = await api<{ annotation: FileAnnotation }>(
            op.kind === "delete" ? `${url(id)}?baseRev=${baseRev}` : url(id),
            op.kind === "delete"
              ? { method: "DELETE" }
              : op.kind === "patch"
                ? { method: "PATCH", body: { ...op.change, baseRev } }
                : { method: "PUT", body: { kind: body!.kind, color: body!.color, anchor: body!.anchor, comment: body!.comment, baseRev } },
          );
          serverRev.set(id, annotation.rev);
          lost.delete(id);
          setUnsaved(id, null);
          // A later change of this one is still on its way: it shows already.
          if ((pending.get(id) ?? 0) <= 1) setLocal(id, annotation.deletedAt ? null : annotation);
          return;
        } catch (e) {
          // Deleting what the server never had: done.
          if (deleting && e instanceof ApiError && e.status === 404) {
            lost.delete(id);
            return;
          }
          const status = e instanceof ApiError ? e.status : 0;
          // A refusal that couldn't be looked into: whose change it is, or whether the id is refused, isn't known.
          let unexplained = false;
          if (status === 409 || status === 404) {
            const found = await fetchOne(id);
            unexplained = found === "unreachable";
            if (found !== "unreachable") {
              // This person's earlier request, whose answer was lost, did arrive: sent again on the rev it made.
              if (found !== "missing" && !adopted && ownLostRequest(id, found.annotation, baseRev)) {
                adopted = true;
                existed = true;
                baseRev = found.annotation.rev;
                known = found.annotation;
                serverRev.set(id, baseRev);
                lost.delete(id);
                continue;
              }
              const theirs = found === "missing" || found.annotation.deletedAt ? null : found.annotation;
              // Someone else's change, or deletion, of an annotation the server has (or had): theirs shows.
              if (existed || found !== "missing") {
                if (found !== "missing") serverRev.set(id, found.annotation.rev);
                else serverRev.delete(id);
                lost.delete(id);
                const mine = get(id);
                setUnsaved(id, null);
                setLocal(id, theirs);
                if (retrying && mine) keepBeside(id, mine, !theirs);
                else toast({ text: t("reader.changedMeanwhile"), tone: "error" });
                return;
              }
            }
          }
          const message = unexplained ? t("reader.notReached") : refusal(e);
          // No answer, or a server error, which doesn't say it wasn't saved: remembered, in case it did arrive.
          if (sent && (status === 0 || status >= 500)) {
            const l = lost.get(id);
            if (l?.baseRev === baseRev) l.sent.push(sent);
            else lost.set(id, { baseRev, sent: [sent] });
          }
          if (deleting) {
            setLocal(id, previous);
            const back = restore ?? (existed ? null : newMark(id, ""));
            if (back) setUnsaved(id, { ...back, message: options.failedMark?.(message) ?? message, busy: false });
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
            previous: known,
            // An id the server refuses (in use, deleted) needs a new one.
            sameId: existed || unexplained || (status !== 409 && status !== 404),
            patch: !existed ? null : retrying ? (mark?.patch ?? null) : op.kind === "patch" ? op.change : null,
            busy: false,
          });
          toast({ text: `${failed} ${message}`.trim(), tone: "error" });
          return;
        }
      }
    };
    const next = (chains.get(id) ?? Promise.resolve()).then(run);
    chains.set(id, next);
    void next.finally(() => {
      if (chains.get(id) === next) chains.delete(id);
      const n = (pending.get(id) ?? 1) - 1;
      if (n > 0) pending.set(id, n);
      else pending.delete(id);
    });
    return next;
  }

  const newMark = (id: string, message: string): UnsavedAnnotation => ({
    id,
    attachmentId,
    message,
    existing: false,
    baseRev: 0,
    previous: null,
    sameId: true,
    patch: null,
    busy: false,
  });

  /** A change made while the annotation wasn't saved: it goes with the next try, as part of what is shown. */
  function absorb(mark: UnsavedAnnotation, op: Op) {
    const patch = op.kind === "patch" && mark.patch ? { ...mark.patch, ...op.change } : null;
    if (patch !== mark.patch) setUnsaved(mark.id, { ...mark, patch });
  }

  /**
   * The person's version, kept as a new annotation not saved: beside someone else's that now shows, or alone when they
   * deleted it.
   */
  function keepBeside(original: string, mine: FileAnnotation, deleted: boolean) {
    keptUntil.set(original, queued);
    const id = randomId();
    const text = deleted ? t("reader.keptDeleted") : t("reader.keptBeside");
    setLocal(id, { ...mine, id, rev: 0, createdBy: me.id, createdByName: me.name, updatedBy: me.id });
    setUnsaved(id, newMark(id, text));
    toast({ text, tone: "error" });
  }

  /**
   * Takes away an annotation that is gone from the screen: deleted on the server, unless the server can't have it. A
   * new one whose first save got no answer may be there: it is deleted too.
   */
  function drop(id: string, before: FileAnnotation, failed: string, failedMark?: (reason: string) => string) {
    const mark = unsaved.get(id);
    setUnsaved(id, null);
    if (!serverRev.has(id) && !pending.has(id) && !lost.has(id) && !mark?.existing) return;
    return send(id, before, { kind: "delete" }, failed, { restore: mark, failedMark });
  }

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
      void send(id, null, { kind: "put", body: a }, t("reader.saveFailed"));
      return a;
    },
    update(id: string, change: Change) {
      const before = get(id);
      if (!before) return;
      setLocal(id, { ...before, ...change, updatedAt: new Date().toISOString(), updatedBy: me.id } as FileAnnotation);
      return send(id, before, { kind: "patch", change }, t("reader.saveFailed"));
    },
    remove(id: string) {
      const before = get(id);
      if (!before) return;
      setLocal(id, null);
      return drop(id, before, t("reader.deleteFailed"));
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
        // Drawn and erased before it was sent: nothing to take away.
        if (!before) return void setUnsaved(id, null);
        return drop(id, before, t("reader.saveFailed"));
      }
      return send(id, before, { kind: "put", body: a }, t("reader.saveFailed"));
    },
    /**
     * Tries again to save what wasn't saved. A new annotation whose id the server refused gets a new one (and starts
     * again from revision 0); one that merely couldn't be saved keeps its id, so that a first try that did arrive
     * isn't saved twice. A change of an annotation the server has is sent again as it was sent (the fields, or the
     * whole annotation), on the rev it was made on.
     */
    retry(id: string) {
      const mark = unsaved.get(id);
      const a = get(id);
      if (!mark || mark.busy) return;
      if (!a) return setUnsaved(id, null);
      const nextId = mark.existing || mark.sameId ? id : randomId();
      if (nextId !== id) {
        setUnsaved(id, null);
        lost.delete(id);
        setLocal(id, null);
        setLocal(nextId, { ...a, id: nextId, rev: 0 });
      }
      setUnsaved(nextId, { ...mark, id: nextId, baseRev: nextId === id ? mark.baseRev : 0, busy: true });
      // The annotation as it is when the request goes out: changes made while waiting are in it.
      const op: Op = mark.existing && mark.patch ? { kind: "patch", change: mark.patch } : { kind: "put", body: () => get(nextId) };
      return send(nextId, mark.previous, op, t("reader.saveFailed"), { retrying: true });
    },
    /**
     * Gives up what wasn't saved: a change of a saved annotation goes back to the server's version (asked for again, in
     * case it changed); a new annotation goes, and is deleted on the server too in case a first save that got no answer
     * arrived. If that deletion can't be made, it stays, marked, with what happened.
     */
    discard(id: string) {
      const mark = unsaved.get(id);
      if (!mark) return;
      const mine = get(id);
      if (!mark.existing) {
        setLocal(id, null);
        if (!mine) return setUnsaved(id, null);
        return drop(id, mine, t("reader.discardFailed"), (reason) => `${t("reader.discardFailed")} ${reason}`.trim());
      }
      setUnsaved(id, null);
      // Requests that got no answer are forgotten, unless they were made on the version this goes back to: if one
      // arrived, the next change is then recognised as made after it, not refused as made after someone else's.
      if (lost.get(id)?.baseRev !== mark.previous?.rev) lost.delete(id);
      if (mark.previous) {
        // What shows is that version: the next change is made on its rev.
        setLocal(id, mark.previous);
        serverRev.set(id, mark.previous.rev);
      }
      // The server's version now: someone may have changed it since.
      void fetchOne(id).then((found) => {
        if (found === "unreachable" || held(id)) return;
        // What is shown now is the server's version: the next change is made on it.
        lost.delete(id);
        if (found !== "missing") serverRev.set(id, found.annotation.rev);
        else serverRev.delete(id);
        setLocal(id, found === "missing" || found.annotation.deletedAt ? null : found.annotation);
      });
    },
  };
}

export type AnnotationStore = ReturnType<typeof annotationStore>;

/** Whether someone may change an annotation (docs/READER.md, "Who may do what"). */
export const canChange = (a: FileAnnotation, me: string | undefined, perms: { canAnnotate: boolean; canEditAll: boolean }) =>
  perms.canEditAll || (perms.canAnnotate && !!me && a.createdBy === me);
