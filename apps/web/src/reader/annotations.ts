import { useSyncExternalStore } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  anchorFirstPage,
  t,
  type AnnotationAnchor,
  type AnnotationColor,
  type AnnotationKind,
  type AnnotationsResponse,
  type FileAnnotation,
} from "@nibloft/shared";
import { api, apiWithSource, ApiError } from "../lib/api";
import { readerKeys } from "../lib/reader";
import { randomId } from "../lib/browser";
import { draftAccessError, mayUseDraft } from "../lib/draft-access";
import { checkAuthorization, hasPageAccessLoss, invalidatePageAuthorization, resourceGeneration } from "../lib/offline-authorization";
import { attachmentAccessId } from "../lib/resource-authorization";
import { sessionChanging, sessionStamp, stableSession } from "../lib/session-change";
import { toast } from "../components/Toasts";
import {
  acquireAnnotationJournal,
  annotationJournalKey,
  annotationJournalLease,
  hasAnnotationCheckpoint,
  offlineAnnotationBinding,
  openAnnotationJournal,
  rememberAnnotationBinding,
  type AnnotationCheckpoint,
  type AnnotationChange as Change,
  type AnnotationDestination,
  type SentAnnotation as Sent,
} from "./annotation-journal";
import { verifyAnnotationAccess } from "./annotation-access";
import { annotationPdfRevision, forgetPdfInkDraft, isIsolatedPdfInk, sealPdfInkDraft } from "./annotation-recovery";
import { recoveryUnavailable, withRecoverySession, type RecoveryScope } from "../team-draft-recovery/client";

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

export interface UnsavedAnnotation {
  id: string;
  message: string;
  existing: boolean;
  baseRev: number;
  previous: FileAnnotation | null;
  sameId: boolean;
  /** Retrying field edits uses PATCH on the original revision. */
  patch: Change | null;
  deleting?: boolean;
  busy: boolean;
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

export function useAnnotations(store: AnnotationStore) {
  return useQuery({
    queryKey: store.key,
    queryFn: ({ signal }) => store.fetchAnnotations(signal),
    enabled: store.readable(),
    staleTime: 30_000,
  });
}

export function useAnnotationStatus(store: AnnotationStore) {
  return useSyncExternalStore(store.subscribe, store.status);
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
export function annotationStore(qc: QueryClient, attachmentId: string, me: Author, destination?: AnnotationDestination) {
  const key = destination ? [...readerKeys.annotations(attachmentId), randomId()] : readerKeys.annotations(attachmentId);
  const stamp = sessionStamp();
  const resources = [attachmentAccessId(attachmentId), destination?.pageId];
  const generation = resourceGeneration(...resources);
  const controller = new AbortController();
  const pending = new Map<string, number>();
  const serverRev = new Map<string, number>();
  const staged = new Set<string>();
  const partialInk = new Set<string>();
  const chains = new Map<string, Promise<unknown>>();
  const lost = new Map<string, { baseRev: number; sent: Sent[] }>();
  const keptUntil = new Map<string, number>();
  const unsaved = new Map<string, UnsavedAnnotation>();
  const checkpoints = new Map<string, AnnotationCheckpoint>();
  const listeners = new Set<() => void>();
  let queued = 0;
  let parked = false;
  const hidden = new Set<string>();
  let release: (() => void) | null = null;
  let authority: Awaited<ReturnType<typeof verifyAnnotationAccess>> | ReturnType<typeof offlineAnnotationBinding>;
  let journal: ReturnType<typeof openAnnotationJournal> | undefined;
  let recoveryScope: { scope: RecoveryScope; pdfRevision: string } | undefined;
  let nextRecoveryProbe = 0;
  let inkPermit: { id: string; token: symbol; recovery: NonNullable<typeof recoveryScope> } | undefined;
  let status = { items: [] as UnsavedAnnotation[], temporary: false, waiting: !!destination, locked: false, heldOffline: false, checking: false };
  function publish(next: Partial<typeof status> = {}) {
    status = { ...status, ...next, items: allowed() ? [...unsaved.values()] : [] };
    listeners.forEach((listen) => listen());
  }
  function setUnsaved(id: string, entry: UnsavedAnnotation | null) {
    if (entry) unsaved.set(id, entry);
    else if (!unsaved.delete(id)) return;
    publish();
  }
  const held = (id: string) => pending.has(id) || staged.has(id) || unsaved.has(id);
  const current = () => {
    checkAuthorization();
    return !controller.signal.aborted && stamp === sessionStamp() && generation === resourceGeneration(...resources) && !sessionChanging();
  };
  const attached = (editing: boolean) => (!destination || !hasPageAccessLoss(destination.pageId)) && mayUseDraft(attachmentAccessId(attachmentId), editing);
  const readable = () => current() && !parked && (!destination || !!me.id) && attached(false) && (!journal || attached(true));
  const allowed = () => readable() && attached(true) && (!destination || (!!journal && authority?.permissions.canAnnotate === true));
  const get = (id: string) => (readable() ? (qc.getQueryData<AnnotationSet>(key)?.byId.get(id) ?? null) : null);
  const setLocal = (id: string, a: FileAnnotation | null) => {
    if (!allowed()) return;
    qc.setQueryData<AnnotationSet>(key, (s) => {
      const byId = new Map(s?.byId ?? []);
      if (a) byId.set(id, a);
      else byId.delete(id);
      return { byId, cursor: s?.cursor ?? null };
    });
  };
  const markFor = (id: string) => (allowed() ? unsaved.get(id) : undefined);
  const mayChange = (a: FileAnnotation | null) => !destination || (!!authority && (!a || canChange(a, me.id, authority.permissions)));
  const accessRefused = (error: unknown) => error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
  const activePdfRevision = () => destination && authority?.instance && annotationPdfRevision(me.id, authority.instance, destination);
  const eligible = () => allowed() && authority?.permissions.canEditAll === true && document.visibilityState === "visible";
  function prepareInkRecovery() {
    const instance = authority?.instance;
    if (!destination || !instance || !navigator.onLine || !eligible() || !crypto.subtle || !navigator.locks || Date.now() < nextRecoveryProbe) return;
    nextRecoveryProbe = Infinity;
    void withRecoverySession(me.id, controller.signal, async (session) => {
      const scope = await session.scope(destination.workspaceId);
      if (scope.instanceId !== instance) throw recoveryUnavailable();
      const fresh = await verifyAnnotationAccess(me.id, destination, session.signal, true);
      if (!fresh.permissions.canAnnotate || !fresh.permissions.canEditAll || fresh.instance !== instance) throw recoveryUnavailable();
      const pdfRevision = activePdfRevision();
      if (!pdfRevision) throw recoveryUnavailable();
      await session.verify();
      return { scope: Object.freeze(scope), pdfRevision };
    }).then(
      (candidate) => {
        if (eligible() && activePdfRevision() === candidate.pdfRevision) recoveryScope = candidate;
        nextRecoveryProbe = 0;
      },
      (error: unknown) => {
        const delay = error instanceof ApiError && [403, 404, 405].includes(error.status) ? 300_000 : 15_000;
        nextRecoveryProbe = Math.max(Date.now() + delay, error instanceof ApiError ? (error.retryAt ?? 0) : 0);
      },
    );
  }
  function park(confirmFileLoss = false) {
    parked = true;
    controller.abort();
    release?.();
    release = null;
    if (confirmFileLoss) invalidatePageAuthorization(attachmentAccessId(attachmentId));
    publish({ locked: true, waiting: false, checking: false });
  }
  function saveCheckpoints() {
    if (!journal || !allowed()) return false;
    const saved = journal.save([...checkpoints.values()]);
    if (saved === status.temporary) publish({ temporary: !saved });
    return saved;
  }
  function invalidateRecovery(record?: AnnotationCheckpoint) {
    if (record?.teamDraft) forgetPdfInkDraft(me.id, record.teamDraft.binding);
  }
  function remember(
    id: string,
    mine: FileAnnotation | null,
    previous: FileAnnotation | null,
    patch: Change | null,
    completedInk?: string,
    permit?: symbol,
  ) {
    if (!journal) return;
    const prior = checkpoints.get(id);
    const captured = inkPermit?.id === completedInk ? inkPermit : undefined;
    if (captured) inkPermit = undefined;
    const newInk =
      captured &&
      captured.token === permit &&
      completedInk === id &&
      eligible() &&
      !previous &&
      !patch &&
      !serverRev.has(id) &&
      !lost.has(id) &&
      (!prior || (partialInk.has(id) && !prior.teamDraft)) &&
      captured.recovery.pdfRevision === activePdfRevision();
    const record: AnnotationCheckpoint = {
      id,
      mine,
      previous: prior ? prior.previous : previous,
      baseRev: prior?.baseRev ?? lost.get(id)?.baseRev ?? serverRev.get(id) ?? previous?.rev ?? 0,
      sameId: prior?.sameId ?? true,
      patch: patch && (prior ? prior.patch && { ...prior.patch, ...patch } : previous ? patch : null),
      unanswered: prior?.unanswered ?? lost.get(id)?.sent ?? [],
      beforeDelete: mine === null ? (prior?.mine ? { annotation: prior.mine, patch: prior.patch } : prior?.beforeDelete) : undefined,
    };
    if (newInk && destination && isIsolatedPdfInk(record, me.id, destination)) {
      record.teamDraft = { binding: Object.freeze({ ...captured.recovery.scope, draftRef: randomId() }), pdfRevision: captured.recovery.pdfRevision };
    }
    invalidateRecovery(prior);
    checkpoints.set(id, record);
    if (completedInk && partialInk.delete(completedInk) && completedInk !== id) checkpoints.delete(completedInk);
    if (saveCheckpoints() && record.teamDraft && destination) void sealPdfInkDraft(me.id, destination, record, current);
  }
  function revise(id: string, fields: Partial<AnnotationCheckpoint>) {
    const record = checkpoints.get(id);
    if (!record) return;
    const next = { ...record, ...fields };
    if (!next.teamDraft) invalidateRecovery(record);
    if (next.teamDraft && (next.baseRev !== 0 || !next.sameId || next.previous || next.mine !== record.mine)) {
      invalidateRecovery(record);
      delete next.teamDraft;
    }
    checkpoints.set(id, next);
    saveCheckpoints();
  }
  function forget(id: string) {
    invalidateRecovery(checkpoints.get(id));
    if (checkpoints.delete(id)) saveCheckpoints();
  }
  function recover() {
    for (const record of journal?.records ?? []) {
      if (!current() || !allowed()) return;
      const { id, mine, previous, baseRev, sameId, patch, unanswered } = record;
      checkpoints.set(id, record);
      if (
        [mine, previous, record.beforeDelete?.annotation].some((item) => item && (item.id !== id || item.attachmentId !== attachmentId)) ||
        !mayChange(previous ?? mine ?? record.beforeDelete?.annotation ?? null)
      ) {
        hidden.add(id);
        continue;
      }
      if (unanswered.length) lost.set(id, { baseRev, sent: unanswered });
      setLocal(id, mine);
      setUnsaved(id, { id, message: "", existing: baseRev > 0, baseRev, previous, sameId, patch, deleting: !mine, busy: false });
    }
  }
  async function connect() {
    if (!destination || !current() || !me.id) return;
    try {
      const leaseKey = annotationJournalLease(me.id, destination);
      const lease = await acquireAnnotationJournal(leaseKey, controller.signal);
      if (!current()) {
        lease?.();
        return;
      }
      if (!lease) {
        publish({ waiting: false, temporary: true });
        return;
      }
      release = lease;
      const durableHere = !!navigator.locks && destination.sha !== null;
      let live = false;
      try {
        authority = await verifyAnnotationAccess(me.id, destination, controller.signal);
        live = true;
      } catch (error) {
        if (!durableHere || !(error instanceof ApiError) || error.status !== 0 || !current() || !attached(true)) throw error;
        // A still-authorized offline reader can start new work. Opening any saved draft requires a live grant.
        authority = offlineAnnotationBinding(leaseKey, stamp);
        if (!authority) throw error;
        if (hasAnnotationCheckpoint(annotationJournalKey(me.id, authority.instance, destination, stamp))) {
          release();
          release = null;
          publish({ waiting: false, heldOffline: true });
          return;
        }
      }
      if (!current() || !authority?.permissions.canAnnotate || !attached(true)) {
        release();
        release = null;
        if (current()) publish({ waiting: false });
        return;
      }
      const durable = durableHere && authority.instance !== null;
      if (live && durable && authority.instance) {
        rememberAnnotationBinding(leaseKey, { stamp, instance: authority.instance, canEditAll: authority.permissions.canEditAll });
      }
      const journalKey = annotationJournalKey(me.id, authority.instance, destination, stamp);
      journal = openAnnotationJournal(journalKey, durable);
      recover();
      publish({ waiting: false, temporary: journal.temporary });
      if (live && durable && !journal.temporary) prepareInkRecovery();
    } catch (error) {
      release?.();
      release = null;
      if (!current()) return;
      if (accessRefused(error)) park();
      else publish({ waiting: false, temporary: true });
    }
  }
  function dispose() {
    controller.abort();
    release?.();
    release = null;
    if (destination) qc.removeQueries({ queryKey: key, exact: true });
  }
  async function recheck(id?: string) {
    if (!destination) return allowed();
    if (!allowed() || status.checking) return false;
    publish({ checking: true });
    try {
      const fresh = await verifyAnnotationAccess(me.id, destination, controller.signal);
      const record = id === undefined ? undefined : checkpoints.get(id);
      if (!allowed()) return false;
      if (
        fresh.instance !== authority?.instance ||
        !fresh.permissions.canAnnotate ||
        (authority.permissions.canEditAll && !fresh.permissions.canEditAll) ||
        ((record?.previous ?? record?.mine) && !canChange((record.previous ?? record.mine)!, me.id, fresh.permissions))
      ) {
        park();
        return false;
      }
      authority = fresh;
      return true;
    } catch (error) {
      if (current() && accessRefused(error)) park();
      return false;
    } finally {
      publish({ checking: false });
    }
  }

  async function fetchAnnotations(signal?: AbortSignal): Promise<AnnotationSet> {
    const before = qc.getQueryData<AnnotationSet>(key);
    const since = before?.cursor ? `?since=${encodeURIComponent(before.cursor)}` : "";
    let res: AnnotationsResponse;
    try {
      res = await api<AnnotationsResponse>(`/attachments/${encodeURIComponent(attachmentId)}/annotations${since}`, { signal });
    } catch (error) {
      if (destination && current() && accessRefused(error)) park(true);
      throw error;
    }
    if (!readable() || signal?.aborted) throw draftAccessError();
    // Merged into what is there now: local changes may have been made while waiting.
    const now = qc.getQueryData<AnnotationSet>(key) ?? before;
    const byId = new Map(res.full ? [] : (now?.byId ?? []));
    if (res.full && now) for (const [id, a] of now.byId) if (held(id)) byId.set(id, a);
    for (const a of res.annotations) {
      if (checkpoints.get(a.id)?.teamDraft) revise(a.id, { teamDraft: undefined });
      if (!held(a.id)) serverRev.set(a.id, a.rev);
      // What "discard" goes back to follows the server: this list won't bring this version again.
      const mark = unsaved.get(a.id);
      if (mark?.existing) setUnsaved(a.id, { ...mark, previous: a });
      if (held(a.id) && (now?.byId.has(a.id) || staged.has(a.id) || checkpoints.has(a.id))) continue;
      // Shown now, as the server has it: the next change is made on it.
      if (!held(a.id)) lost.delete(a.id);
      byId.set(a.id, a);
    }
    for (const id of res.deleted) {
      if (checkpoints.get(id)?.teamDraft) revise(id, { teamDraft: undefined });
      if (!held(id)) serverRev.delete(id);
      const mark = unsaved.get(id);
      if (mark?.existing) setUnsaved(id, { ...mark, previous: null });
      if (held(id)) continue;
      lost.delete(id);
      byId.delete(id);
    }
    return { byId, cursor: res.cursor };
  }

  const url = (id: string) => `/attachments/${encodeURIComponent(attachmentId)}/annotations/${encodeURIComponent(id)}`;

  /** A missing annotation and loss of file access can both return 404. */
  async function fetchOne(id: string) {
    try {
      const result = await apiWithSource<{ annotation: FileAnnotation }>(url(id), controller.signal);
      return result.fromOffline ? ("unreachable" as const) : result.data;
    } catch (error) {
      if (!current()) return "unreachable" as const;
      if (error instanceof ApiError && error.status === 404) {
        return !destination || (await recheck(id)) ? ("missing" as const) : ("unreachable" as const);
      }
      if (destination && accessRefused(error)) park();
      return "unreachable" as const;
    }
  }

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
      if (!allowed()) return;
      // Already in the copy kept beside someone else's version: sending it would overwrite theirs.
      if (!deleting && (keptUntil.get(id) ?? 0) >= ticket) return;
      const mark = markFor(id);
      // Behind a change that wasn't saved: what is shown goes with the next try. A try discarded meanwhile isn't made.
      if (retrying ? !mark : mark) {
        if (mark && !retrying) absorb(mark, op);
        return;
      }
      // The base is the last rev this screen knows the server took from it: an unsaved mark's, or that of requests that
      // got no answer. Never a rev the list brought meanwhile for something not saved, which may be someone else's.
      const own = retrying ? mark : restore;
      const unanswered = lost.get(id);
      let existed = own ? own.existing : unanswered ? unanswered.baseRev > 0 : serverRev.has(id) || (checkpoints.get(id)?.baseRev ?? 0) > 0;
      let baseRev = own ? own.baseRev : unanswered ? unanswered.baseRev : (serverRev.get(id) ?? checkpoints.get(id)?.baseRev ?? 0);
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
          const knownAttempts = lost.get(id)?.sent ?? [];
          const attempts = sent && !knownAttempts.some((attempt) => sameValue(attempt, sent)) ? [...knownAttempts, sent] : knownAttempts;
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
          let saved: FileAnnotation | undefined;
          const transmit = async () => {
            if (!allowed()) return;
            revise(id, { baseRev, unanswered: attempts });
            const { annotation } = await api<{ annotation: FileAnnotation }>(
              op.kind === "delete" ? `${url(id)}?baseRev=${baseRev}` : url(id),
              op.kind === "delete"
                ? { method: "DELETE", signal }
                : op.kind === "patch"
                  ? { method: "PATCH", body: { ...op.change, baseRev }, signal }
                  : { method: "PUT", body: { kind: body!.kind, color: body!.color, anchor: body!.anchor, comment: body!.comment, baseRev }, signal },
            );
            saved = annotation;
          };
          if (destination) await stableSession(transmit, signal);
          else await transmit();
          if (!allowed() || !saved) return;
          serverRev.set(id, saved.rev);
          lost.delete(id);
          setUnsaved(id, null);
          // Keep the latest checkpoint when a later change is queued or a stroke is still staged.
          if ((pending.get(id) ?? 0) > 1 || staged.has(id)) revise(id, { baseRev: saved.rev, previous: saved, unanswered: [] });
          else {
            forget(id);
            setLocal(id, saved.deletedAt ? null : saved);
          }
          return;
        } catch (e) {
          if (!allowed()) return;
          if (destination && e instanceof ApiError && accessRefused(e) && e.status !== 404) {
            park();
            return;
          }
          // Check file access before treating an ambiguous 404 as a deletion.
          if (deleting && e instanceof ApiError && e.status === 404 && (!destination || (await recheck(id)))) {
            if (!allowed()) return;
            lost.delete(id);
            forget(id);
            setUnsaved(id, null);
            return;
          }
          const status = e instanceof ApiError ? e.status : 0;
          // A refusal that couldn't be looked into: whose change it is, or whether the id is refused, isn't known.
          let unexplained = false;
          if (status === 409 || status === 404) {
            const found = await fetchOne(id);
            if (!allowed()) return;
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
                revise(id, { baseRev, previous: known, unanswered: [] });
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
                if (retrying && mine && !deleting) keepBeside(id, mine, !theirs);
                forget(id);
                if (!retrying || !mine || deleting) toast({ text: t("reader.changedMeanwhile"), tone: "error" });
                return;
              }
            }
          }
          const message = unexplained ? t("reader.notReached") : refusal(e);
          // No answer, or a server error, which doesn't say it wasn't saved: remembered, in case it did arrive.
          if (sent && (status === 0 || status >= 500)) {
            const l = lost.get(id);
            if (l?.baseRev !== baseRev) lost.set(id, { baseRev, sent: [sent] });
            else if (!l.sent.some((attempt) => sameValue(attempt, sent))) l.sent = [...l.sent, sent];
          }
          const sameId = existed || unexplained || (status !== 409 && status !== 404);
          revise(id, { baseRev, previous: checkpoints.get(id)?.previous ?? known, sameId, unanswered: lost.get(id)?.sent ?? [] });
          if (deleting) {
            if (destination) {
              setLocal(id, previous);
              setUnsaved(id, { id, existing: existed, previous: known ?? previous, baseRev, message, sameId: true, patch: null, deleting: true, busy: false });
              toast({ text: `${failed} ${message}`.trim(), tone: "error" });
              return;
            }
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
            message,
            existing: existed,
            baseRev,
            previous: known,
            // An id the server refuses (in use, deleted) needs a new one.
            sameId,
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
    const copy = { ...mine, id, rev: 0, createdBy: me.id, createdByName: me.name, updatedBy: me.id };
    invalidateRecovery(checkpoints.get(original));
    checkpoints.delete(original);
    remember(id, copy, null, null);
    setLocal(id, copy);
    setUnsaved(id, newMark(id, text));
    toast({ text, tone: "error" });
  }

  /**
   * Takes away an annotation that is gone from the screen: deleted on the server, unless the server can't have it. A
   * new one whose first save got no answer may be there: it is deleted too.
   */
  function drop(id: string, before: FileAnnotation, failed: string, failedMark?: (reason: string) => string) {
    const mark = markFor(id);
    staged.delete(id);
    setUnsaved(id, null);
    if (!serverRev.has(id) && !pending.has(id) && !lost.has(id) && !mark?.existing && !checkpoints.get(id)?.baseRev) return forget(id);
    remember(id, null, before, null);
    return send(id, before, { kind: "delete" }, failed, { restore: mark, failedMark });
  }

  function retry(id: string) {
    if (!allowed()) return;
    const mark = markFor(id);
    const a = get(id);
    if (!mark || mark.busy) return;
    if (mark.deleting) {
      setLocal(id, null);
      setUnsaved(id, { ...mark, busy: true });
      return send(id, mark.previous, { kind: "delete" }, t("reader.deleteFailed"), { retrying: true });
    }
    if (!a) return setUnsaved(id, null);
    const nextId = mark.existing || mark.sameId ? id : randomId();
    if (nextId !== id) {
      const next = { ...a, id: nextId, rev: 0 };
      invalidateRecovery(checkpoints.get(id));
      checkpoints.delete(id);
      remember(nextId, next, null, null);
      setUnsaved(id, null);
      lost.delete(id);
      setLocal(id, null);
      setLocal(nextId, next);
    }
    setUnsaved(nextId, { ...mark, id: nextId, baseRev: nextId === id ? mark.baseRev : 0, busy: true });
    const op: Op = mark.existing && mark.patch ? { kind: "patch", change: mark.patch } : { kind: "put", body: () => get(nextId) };
    return send(nextId, mark.previous, op, t("reader.saveFailed"), { retrying: true });
  }

  function discard(id: string) {
    if (!allowed()) return;
    const mark = markFor(id);
    if (!mark || (destination && mark.busy)) return;
    const mine = get(id);
    const beforeDelete = mark.deleting ? checkpoints.get(id)?.beforeDelete : undefined;
    if (beforeDelete) {
      revise(id, { mine: beforeDelete.annotation, patch: beforeDelete.patch, beforeDelete: undefined });
      setLocal(id, beforeDelete.annotation);
      setUnsaved(id, { ...mark, patch: beforeDelete.patch, message: "", deleting: false });
      return;
    }
    if (!mark.existing && !mark.deleting) {
      setLocal(id, null);
      if (!mine) {
        forget(id);
        return setUnsaved(id, null);
      }
      return drop(id, mine, t("reader.discardFailed"), (reason) => `${t("reader.discardFailed")} ${reason}`.trim());
    }
    forget(id);
    setUnsaved(id, null);
    // Keep an unanswered request if discard returns to the revision that request used.
    if (lost.get(id)?.baseRev !== mark.previous?.rev) lost.delete(id);
    setLocal(id, mark.previous);
    if (mark.previous) serverRev.set(id, mark.previous.rev);
    void fetchOne(id).then((found) => {
      if (!allowed() || found === "unreachable" || held(id)) return;
      lost.delete(id);
      if (found !== "missing") serverRev.set(id, found.annotation.rev);
      else serverRev.delete(id);
      setLocal(id, found === "missing" || found.annotation.deletedAt ? null : found.annotation);
    });
  }

  return {
    key,
    connect,
    dispose,
    pause: () => {
      parked = true;
    },
    status: () => status,
    items: () => (allowed() ? status.items : []),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    readable,
    editable: allowed,
    fetchAnnotations,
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
      if (!allowed() || hidden.has(id)) return a;
      remember(id, a, null, null);
      setLocal(id, a);
      void send(id, null, { kind: "put", body: a }, t("reader.saveFailed"));
      return a;
    },
    update(id: string, change: Change) {
      const before = get(id);
      if (!allowed() || !before || hidden.has(id) || !mayChange(before)) return;
      const after = { ...before, ...change, updatedAt: new Date().toISOString(), updatedBy: me.id };
      remember(id, after, before, change);
      setLocal(id, after);
      return send(id, before, { kind: "patch", change }, t("reader.saveFailed"));
    },
    remove(id: string) {
      if (!allowed()) return;
      const before = get(id);
      if (!before || hidden.has(id) || !mayChange(before)) return;
      setLocal(id, null);
      return drop(id, before, t("reader.deleteFailed"));
    },
    /** Shown at once, sent later by `flush` (ink, while drawing). */
    stage(id: string, a: FileAnnotation | null, change: Change | null = null, completedInk?: string, permit?: symbol) {
      const before = get(id);
      if (!allowed() || hidden.has(id) || !mayChange(before ?? a)) return false;
      remember(id, a, before, change, completedInk, permit);
      staged.add(id);
      setLocal(id, a);
      return true;
    },
    /** Capture authority at the start of a live pointer gesture, before any intent is journaled. */
    beginPdfInk(id: string) {
      if (!destination || !eligible() || status.temporary || checkpoints.has(id) || serverRev.has(id) || get(id)) return;
      const ready = recoveryScope;
      if (ready && ready.pdfRevision === activePdfRevision()) {
        const token = Symbol();
        inkPermit = { id, token, recovery: ready };
        return token;
      }
      prepareInkRecovery();
    },
    /** Checkpoint a live stroke without adding a second visible mark underneath the pointer. */
    checkpointInk(a: FileAnnotation) {
      if (!allowed() || a.attachmentId !== attachmentId || a.createdBy !== me.id) return;
      partialInk.add(a.id);
      remember(a.id, a, null, null);
    },
    cancelInk(id: string) {
      if (inkPermit?.id === id) inkPermit = undefined;
      if (allowed() && partialInk.delete(id)) forget(id);
    },
    flushComment(id: string, previous: FileAnnotation, comment: string | null) {
      if (!allowed() || !staged.has(id) || hidden.has(id) || !mayChange(previous)) return;
      staged.delete(id);
      return send(id, previous, { kind: "patch", change: { comment } }, t("reader.saveFailed"));
    },
    /** Sends the annotation as it is now: created or replaced, or deleted when it is gone. */
    flush(id: string, before: FileAnnotation | null) {
      if (!allowed() || hidden.has(id)) return;
      staged.delete(id);
      const a = get(id);
      if (!a) {
        // Drawn and erased before it was sent: nothing to take away.
        if (!before) {
          forget(id);
          return setUnsaved(id, null);
        }
        return drop(id, before, t("reader.saveFailed"));
      }
      return send(id, before, { kind: "put", body: a }, t("reader.saveFailed"));
    },
    retry(id: string) {
      if (!markFor(id)) return;
      return destination
        ? recheck(id).then((ok) => {
            if (ok) return retry(id);
          })
        : retry(id);
    },
    discard(id: string) {
      if (!markFor(id)) return;
      return destination
        ? recheck(id).then((ok) => {
            if (ok) return discard(id);
          })
        : discard(id);
    },
    async review(ids: string[], action: "retry" | "discard") {
      if (!(await recheck())) return;
      for (const id of ids) {
        if (action === "retry") await retry(id);
        else await discard(id);
      }
    },
  };
}

export type AnnotationStore = ReturnType<typeof annotationStore>;

/** Whether someone may change an annotation (docs/READER.md, "Who may do what"). */
export const canChange = (a: FileAnnotation, me: string | undefined, perms: { canAnnotate: boolean; canEditAll: boolean }) =>
  perms.canEditAll || (perms.canAnnotate && !!me && a.createdBy === me);
