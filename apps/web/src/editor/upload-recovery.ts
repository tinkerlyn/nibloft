import { t, type StorageLimitReason } from "@nibloft/shared";
import { ApiError, beginApiOperation, checkStorageRetry } from "../lib/api";
import { storageChanged } from "../lib/client-policy";
import { authorizedPageWorkspace } from "../lib/offline-authorization";
import { randomId } from "../lib/browser";
import { sessionChanging, sessionStamp, stableSession } from "../lib/session-change";
import { sharedStorageLimitReason } from "../lib/storage-limit";
import { uuidv7 } from "../surface/ids";
import { toast } from "../components/Toasts";
import { lockedNow, uploadAuthority, type FileCellDestination } from "./upload-access";
import { signalUploadJournal, subscribeToUploadJournal, uploadJournal, type HeldUpload, type UploadJournal } from "./upload-journal";

export interface UploadedFile {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  url: string;
}

async function uploadFile(pageId: string, file: File, signal: AbortSignal, current: () => boolean, kind?: "card-image"): Promise<UploadedFile> {
  signal.throwIfAborted();
  const form = new FormData();
  form.append("file", file, file.name);
  const query = kind ? `?kind=${kind}` : "";
  const path = `/pages/${encodeURIComponent(pageId)}/attachments${query}`;
  const onError = beginApiOperation(path, "POST");
  const res = await fetch(`/api${path}`, { method: "POST", body: form, credentials: "same-origin", redirect: "error", signal });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw onError(res.status, data, res.headers.get("retry-after"));
  if (!data?.attachment?.url) throw new ApiError(502, "internal", t("error.internal"));
  if (kind === "card-image" && current()) {
    signal.throwIfAborted();
    const image = new Image();
    const cancel = () => image.removeAttribute("src");
    signal.addEventListener("abort", cancel, { once: true });
    try {
      image.referrerPolicy = "no-referrer";
      image.src = data.attachment.url;
      await image.decode();
    } catch {
      signal.throwIfAborted();
      throw new ApiError(422, "bad_image", t("error.cardImageUnreadable"));
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  return data.attachment;
}

async function prepareCellFile(pageId: string, cell: FileCellDestination, uploadId: string, file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  const form = new FormData();
  form.append("file", file, file.name);
  const query = new URLSearchParams({ propertyId: cell.propertyId, uploadId });
  const path = `/databases/${encodeURIComponent(cell.databaseId)}/rows/${encodeURIComponent(pageId)}?${query}`;
  const onError = beginApiOperation(path, "PATCH");
  const response = await fetch(`/api${path}`, { method: "PATCH", body: form, credentials: "same-origin", redirect: "error", signal });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw onError(response.status, data, response.headers.get("retry-after"));
  if (response.headers.has("x-nibloft-offline") || data?.fileUpload?.id !== uploadId) throw new ApiError(502, "internal", t("error.internal"));
}

interface UploadDestination {
  pageId: string;
  owner: string;
  ownsSession: () => boolean;
  cell?: FileCellDestination;
  /** The list of the page's files. What is kept for it isn't offered to the page's text, nor the other way round. */
  list?: boolean;
  restore?: () => UploadTarget;
  journal?: UploadJournal;
}

export interface UploadTarget {
  apply?: (files: UploadedFile[]) => void | boolean | Promise<void | boolean>;
  applyFileCell?: (uploadIds: string[], signal: AbortSignal) => Promise<boolean>;
  valid?: () => boolean;
  cleanup?: () => void;
  kind?: "card-image";
}

export type UploadSelection = File[] | ((signal: AbortSignal) => Promise<File[]>);

interface Operation {
  stamp: string;
  controller: AbortController;
  changed: boolean;
  /** File bytes left for the server, whatever its answer. */
  sent: boolean;
}

const ACCESS_LOST = new Set([401, 403, 404, 410]);
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const ACCESS_WINDOW_MS = 60_000;
const activeTargets = new Map<string, symbol>();
let lastOrder = 0;

export const EMPTY_UPLOAD_STATE = {
  busy: false,
  checking: false,
  count: 0,
  names: [] as string[],
  errors: [] as string[],
  retryAt: undefined as number | undefined,
  canRetry: false,
  canDiscard: false,
  locked: false,
  temporary: false,
  uncertain: false,
  restored: false,
  quota: false,
  quotaReason: undefined as StorageLimitReason | undefined,
  /** The space whose storage refused these files, known while the access check below is recent. */
  quotaWorkspace: undefined as string | undefined,
};

export function createUploadRecovery({ pageId, owner, ownsSession, cell, list, restore, journal = uploadJournal }: UploadDestination) {
  const scope = JSON.stringify([location.origin, owner, pageId, cell?.databaseId, cell?.propertyId, ...(list ? ["files"] : [])]);
  const token = Symbol();
  const owned = new Set<string>();
  let generation = 0;
  let recheckWhenIdle = false;
  let original: UploadTarget | undefined;
  let operation: Operation | undefined;
  let verified: { stamp: string; workspaceId: string; entries: HeldUpload[] } | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let knownPending = false;
  let checking = false;
  let errors: string[] = [];
  let snapshotStamp = sessionStamp();
  let state = EMPTY_UPLOAD_STATE;
  const listeners = new Set<() => void>();

  function sessionIsCurrent(stamp: string) {
    return ownsSession() && !sessionChanging() && sessionStamp() === stamp;
  }

  function publish() {
    snapshotStamp = sessionStamp();
    const entries = verified?.entries ?? [];
    const ready = entries.filter((entry) => entry.reason !== "uncertain");
    const retryAt = Math.max(0, ...ready.map((entry) => entry.retryAt ?? 0)) || undefined;
    const refused = entries.filter((entry) => entry.reason === "storage_limit");
    state = {
      busy: !!operation && !checking,
      checking,
      count: entries.length,
      names: entries.map((entry) => entry.name),
      errors,
      retryAt,
      canRetry: ready.length > 0,
      canDiscard: entries.length > 0 && !entries.some((entry) => (entry.sendingUntil ?? 0) > Date.now()),
      locked: knownPending && !verified,
      temporary: [...owned].some((id) => journal.temporary(id)) || entries.some((entry) => journal.temporary(entry.id)),
      uncertain: entries.some((entry) => entry.reason === "uncertain"),
      restored: entries.length > 0 && !original && !cell && !list,
      quota: refused.length > 0,
      quotaReason: sharedStorageLimitReason(refused.map((entry) => entry.limitReason)),
      quotaWorkspace: refused.length ? verified?.workspaceId : undefined,
    };
    listeners.forEach((listen) => listen());
  }

  function clearVerification() {
    clearTimeout(expiry);
    verified = undefined;
    errors = [];
  }

  function invalidate() {
    generation++;
    recheckWhenIdle = false;
    operation?.controller.abort();
    operation = undefined;
    checking = false;
    clearVerification();
    publish();
  }

  function releaseOriginal() {
    for (const id of owned) activeTargets.delete(id);
    owned.clear();
    const target = original;
    original = undefined;
    target?.cleanup?.();
  }

  function reset() {
    const changed = owned.size > 0;
    releaseOriginal();
    knownPending = false;
    invalidate();
    if (changed) signalUploadJournal(token);
  }

  function current(op: Operation, target?: UploadTarget) {
    return operation === op && !op.controller.signal.aborted && sessionIsCurrent(op.stamp) && (target?.valid?.() ?? true);
  }

  function showError(error: unknown, file?: File) {
    const message = error instanceof ApiError ? error.message : t(error instanceof TypeError ? "offline.unavailable" : "error.internal");
    errors = [...errors, file ? t("editor.uploadFailed", { name: file.name, error: message }) : message];
  }

  async function check(op: Operation, signal: AbortSignal) {
    const { workspaceId, instanceId } = await uploadAuthority(owner, pageId, cell, signal);
    const destination = JSON.stringify([scope, workspaceId, instanceId ?? op.stamp]);
    return { workspaceId, destination, tentative: JSON.stringify([scope, workspaceId, op.stamp, "preflight"]), durable: instanceId !== null };
  }

  /** Whether the person may still add files in the same place. Needed before each further file of a retry. */
  async function stillAt(op: Operation, authority: Awaited<ReturnType<typeof check>>, signal: AbortSignal) {
    const fresh = await check(op, signal).catch(() => undefined);
    return fresh?.destination === authority.destination;
  }

  async function reveal(op: Operation, authority: Awaited<ReturnType<typeof check>>) {
    if (!current(op, original)) return;
    let entries: HeldUpload[];
    try {
      const results = await Promise.allSettled([journal.read(authority.destination), journal.read(authority.tentative)]);
      if (results.every((result) => result.status === "rejected")) throw new Error("Upload recovery storage unavailable");
      entries = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
    } catch {
      if (current(op, original) && knownPending) showError(new ApiError(0, "storage", t("editor.uploadRecoveryUnavailable")));
      return;
    }
    if (!current(op, original)) return;
    const belongsHere = (entry: HeldUpload) => (original ? owned.has(entry.id) : !!restore && !activeTargets.has(entry.id));
    entries = entries.filter(belongsHere).sort((a, b) => a.order - b.order);
    if (!entries.length && original) releaseOriginal();
    knownPending = entries.length > 0;
    verified = { stamp: op.stamp, workspaceId: authority.workspaceId, entries };
    clearTimeout(expiry);
    if (entries.length) expiry = setTimeout(invalidate, ACCESS_WINDOW_MS);
  }

  async function change(entry: HeldUpload, next: HeldUpload | undefined, authorized: () => boolean) {
    try {
      return await journal.change(entry, next, authorized);
    } catch {
      throw new ApiError(0, "storage", t("editor.uploadRecoveryUnavailable"));
    }
  }

  async function keep(
    op: Operation,
    authority: { destination: string; durable: boolean },
    file: File,
    reason: HeldUpload["reason"],
    kind?: HeldUpload["kind"],
    limitReason?: StorageLimitReason,
  ) {
    const id = randomId();
    if (current(op, original) && original) {
      owned.add(id);
      activeTargets.set(id, token);
    }
    lastOrder = Math.max(Date.now(), lastOrder + 1);
    // Keep an explicit name: some browser versions clone File objects as Blobs.
    const entry: HeldUpload = {
      id,
      revision: randomId(),
      scope,
      destination: authority.destination,
      order: lastOrder,
      blob: file,
      name: file.name,
      lastModified: file.lastModified,
      reason,
      limitReason,
      kind,
    };
    await journal.add(entry, authority.durable);
    op.changed = true;
    if (current(op)) knownPending = true;
    return entry;
  }

  async function applyFiles(op: Operation, target: UploadTarget, files: UploadedFile[]) {
    try {
      return !!target.apply && current(op, target) && (await target.apply(files)) !== false;
    } catch (error) {
      if (current(op, target) && (!(error instanceof ApiError) || !ACCESS_LOST.has(error.status))) showError(error);
      return false;
    }
  }

  async function submitCellFiles(op: Operation, target: UploadTarget, entries: HeldUpload[], authority: Awaited<ReturnType<typeof check>>, retry = false) {
    if (!cell || !target.applyFileCell) return;
    const signal = op.controller.signal;
    const authorized = () => current(op, target);
    const prepared: { entry: HeldUpload; id: string }[] = [];
    let accessLost = false;
    let attempted = false;
    for (const entry of entries) {
      if (!authorized()) break;
      if (entry.reason === "uncertain") continue;
      const stage = entry.fileCellUpload ?? { id: uuidv7(), prepared: false };
      if (retry && !stage.prepared) {
        if (attempted && !(await stillAt(op, authority, signal))) {
          accessLost = true;
          break;
        }
        attempted = true;
      }
      const attempt = { ...entry, fileCellUpload: stage, revision: randomId(), sendingUntil: Date.now() + UPLOAD_TIMEOUT_MS };
      if (!(await change(entry, attempt, authorized))) continue;
      op.changed = true;
      if (!authorized()) {
        await change(attempt, { ...attempt, revision: randomId(), sendingUntil: undefined }, () => true);
        break;
      }
      try {
        if (!stage.prepared) {
          op.sent = true;
          const file = new File([entry.blob], entry.name, { type: entry.blob.type, lastModified: entry.lastModified });
          await prepareCellFile(pageId, cell, stage.id, file, signal);
        }
        prepared.push({ entry: attempt, id: stage.id });
        continue;
      } catch (error) {
        accessLost = error instanceof ApiError && ACCESS_LOST.has(error.status) && error.code !== "file_upload_expired";
        const quota = error instanceof ApiError && error.code === "storage_limit";
        const limited = error instanceof ApiError && error.status === 429;
        await change(attempt, {
          ...attempt,
          revision: randomId(),
          sendingUntil: undefined,
          reason: quota ? "storage_limit" : limited ? entry.reason : "access",
          limitReason: quota ? error.reason : limited ? entry.limitReason : undefined,
          retryAt: error instanceof ApiError ? error.retryAt : undefined,
        }, () => true);
        if (quota) continue;
        if (authorized() && !accessLost) showError(error);
        break;
      }
    }
    let applied = false;
    if (!accessLost && prepared.length && authorized()) {
      try {
        const fresh = await check(op, signal);
        if (fresh.destination === authority.destination && authorized()) applied = await target.applyFileCell(prepared.map(({ id }) => id), signal);
      } catch (error) {
        accessLost = error instanceof ApiError && ACCESS_LOST.has(error.status) && error.code !== "file_upload_expired";
        if (!accessLost && authorized()) showError(error);
      }
    }
    for (const { entry, id } of prepared) {
      await change(entry, applied ? undefined : {
        ...entry,
        revision: randomId(),
        fileCellUpload: { id, prepared: true },
        reason: "access",
        limitReason: undefined,
        sendingUntil: undefined,
      }, () => true);
    }
    if (!accessLost && authorized()) {
      const fresh = await check(op, signal);
      if (fresh.destination === authority.destination) await reveal(op, fresh);
    }
  }

  async function run(checkingOnly: boolean, work: (op: Operation, signal: AbortSignal) => Promise<void>, lockSession = true) {
    if (operation || !navigator.onLine || !sessionIsCurrent(sessionStamp())) return;
    if (original?.valid?.() === false) releaseOriginal();
    const op = { stamp: sessionStamp(), controller: new AbortController(), changed: false, sent: false };
    const timeout = setTimeout(() => op.controller.abort(new ApiError(408, "timeout", t("common.errorStatus", { status: 408 }))), UPLOAD_TIMEOUT_MS);
    operation = op;
    checking = checkingOnly;
    clearVerification();
    publish();
    try {
      const execute = async () => {
        if (current(op)) await work(op, op.controller.signal);
      };
      await (lockSession ? stableSession(execute, op.controller.signal) : execute());
    } catch (error) {
      if (current(op) && !checkingOnly) showError(error);
      if (operation === op && op.controller.signal.reason instanceof ApiError && !checkingOnly && sessionIsCurrent(op.stamp)) {
        showError(op.controller.signal.reason);
      }
    } finally {
      clearTimeout(timeout);
      if (operation === op) {
        if (!owned.size) releaseOriginal();
        operation = undefined;
        checking = false;
        publish();
        if (recheckWhenIdle) {
          recheckWhenIdle = false;
          void recheck();
        }
      }
      if (op.changed) signalUploadJournal(token);
      if (op.sent) void storageChanged();
    }
  }

  async function start(selection: UploadSelection, target: UploadTarget) {
    if (operation || original || knownPending || !sessionIsCurrent(sessionStamp())) {
      target.cleanup?.();
      return;
    }
    if (!navigator.onLine) {
      target.cleanup?.();
      errors = [t("offline.unavailable")];
      publish();
      return;
    }
    original = target;
    const stamp = sessionStamp();
    const kept: HeldUpload[] = [];
    let unsent = false;
    const workspaceId = authorizedPageWorkspace(pageId) ?? (cell ? authorizedPageWorkspace(cell.databaseId) : undefined);
    await run(
      false,
      async (op, signal) => {
        const files = typeof selection === "function" ? await selection(signal) : selection;
        if (!files.length) return;
        unsent = !cell;
        const retainBeforeCheck = async () => {
          if (!workspaceId) return;
          const tentative = { destination: JSON.stringify([scope, workspaceId, op.stamp, "preflight"]), durable: true };
          for (const file of files) kept.push(await keep(op, tentative, file, "access", target.kind));
        };
        let entered = false;
        try {
          await stableSession(async () => {
            entered = true;
            if (!current(op, target)) return retainBeforeCheck();
            let authority: Awaited<ReturnType<typeof check>>;
            try {
              authority = await check(op, signal);
            } catch (error) {
              await retainBeforeCheck();
              throw error;
            }
            if (cell) {
              const entries: HeldUpload[] = [];
              for (const file of files) entries.push(await keep(op, authority, file, "access"));
              await submitCellFiles(op, target, entries, authority);
              return;
            }
            const uploaded: { file: File; result: UploadedFile }[] = [];
            let accessLost = false;
            for (const [index, file] of files.entries()) {
              if (!current(op, target)) {
                for (const held of files.slice(index)) kept.push(await keep(op, authority, held, "access", target.kind));
                break;
              }
              try {
                op.sent = true;
                const result = await uploadFile(pageId, file, signal, () => current(op, target), target.kind);
                uploaded.push({ file, result });
              } catch (error) {
                accessLost = error instanceof ApiError && ACCESS_LOST.has(error.status);
                if (error instanceof ApiError && error.code === "storage_limit") {
                  kept.push(await keep(op, authority, file, "storage_limit", target.kind, error.reason));
                  continue;
                }
                if (accessLost || !current(op, target)) {
                  kept.push(await keep(op, authority, file, accessLost ? "access" : "uncertain", target.kind));
                  for (const held of files.slice(index + 1)) kept.push(await keep(op, authority, held, "access", target.kind));
                  break;
                }
                showError(error, file);
                if (!(error instanceof ApiError) || error.status === 429 || error.status >= 500) break;
              }
            }
            const placed = uploaded.length > 0 && !accessLost && current(op, target) && (await applyFiles(op, target, uploaded.map(({ result }) => result)));
            unsent = !placed || uploaded.length < files.length;
            if (!placed) {
              for (const { file } of uploaded) {
                kept.push(await keep(op, authority, file, "uncertain", target.kind));
              }
            }
            if (accessLost) {
              clearVerification();
              return;
            }
            if (owned.size && current(op, target)) {
              const fresh = await check(op, signal);
              if (fresh.destination === authority.destination) await reveal(op, fresh);
            }
          }, signal);
        } catch (error) {
          if (!entered) await retainBeforeCheck();
          throw error;
        }
      },
      false,
    );
    if (!operation && original === target && !owned.size) releaseOriginal();
    if (unsent && sessionStamp() === stamp && (await lockedNow(pageId))) await giveUp(kept);
  }

  /** Somebody locked the page meanwhile. The files aren't kept for when it is unlocked: the person is told, and still has them. */
  async function giveUp(kept: HeldUpload[]) {
    for (const entry of kept) await journal.change(entry, undefined, () => true).catch(() => false);
    if (kept.some(({ id }) => owned.has(id))) releaseOriginal();
    if (!operation) {
      knownPending = false;
      invalidate();
    }
    if (kept.length) signalUploadJournal(token);
    toast({ text: t("error.pageLocked"), tone: "error" });
  }

  async function resolve(retry: boolean) {
    const selection = verified;
    if (!selection?.entries.length || operation || !sessionIsCurrent(selection.stamp)) return;
    if (retry && (!state.canRetry || (state.retryAt ?? 0) > Date.now())) return;
    if (!retry && !state.canDiscard) return;
    if (original?.valid?.() === false) {
      releaseOriginal();
      invalidate();
      await recheck();
      return;
    }
    const restored = !original && retry ? restore?.() : undefined;
    const target = original ?? restored;
    if (retry && !target) return;
    try {
      await run(false, async (op, signal) => {
        if (retry && selection.entries.some((entry) => entry.reason === "storage_limit")) {
          await checkStorageRetry(selection.workspaceId, true);
          if (!current(op, target)) return;
        }
        // Last, so that the page's own access is the newest answer when the files are sent.
        const authority = await check(op, signal);
        if (selection.entries.some((entry) => entry.destination !== authority.destination && entry.destination !== authority.tentative)) return;
        if (cell && retry && target) return submitCellFiles(op, target, selection.entries, authority, true);
        const authorized = () => current(op, target);
        const uploaded: { entry: HeldUpload; result: UploadedFile }[] = [];
        let accessLost = false;
        let attempted = false;
        for (const entry of selection.entries) {
          if (!authorized()) break;
          if (!retry) {
            op.changed = (await change(entry, undefined, authorized)) || op.changed;
            continue;
          }
          if (entry.reason === "uncertain") continue;
          if (attempted && !(await stillAt(op, authority, signal))) {
            accessLost = true;
            break;
          }
          attempted = true;
          // Commit the attempt marker before sending bytes. A different tab or a reload
          // can never replay a POST with an unknown outcome.
          const attempt: HeldUpload = {
            ...entry,
            revision: randomId(),
            reason: "uncertain",
            limitReason: undefined,
            sendingUntil: Date.now() + UPLOAD_TIMEOUT_MS,
          };
          if (!(await change(entry, attempt, authorized))) continue;
          op.changed = true;
          if (!authorized()) {
            await change(attempt, entry, () => true);
            break;
          }
          try {
            const file = new File([entry.blob], entry.name, { type: entry.blob.type, lastModified: entry.lastModified });
            op.sent = true;
            const result = await uploadFile(pageId, file, signal, authorized, entry.kind);
            uploaded.push({ entry: attempt, result });
          } catch (error) {
            accessLost = error instanceof ApiError && ACCESS_LOST.has(error.status);
            let reason: HeldUpload["reason"] = "uncertain";
            let limitReason: HeldUpload["limitReason"];
            if (accessLost) reason = "access";
            else if (error instanceof ApiError && error.code === "storage_limit") {
              reason = "storage_limit";
              limitReason = error.reason;
            } else if (error instanceof ApiError && error.status === 429) {
              reason = entry.reason;
              limitReason = entry.limitReason;
            }
            await change(
              attempt,
              {
                ...attempt,
                revision: randomId(),
                sendingUntil: undefined,
                reason,
                limitReason,
                retryAt: error instanceof ApiError ? error.retryAt : undefined,
              },
              () => true,
            );
            if (accessLost || !authorized()) break;
            if (!(error instanceof ApiError) || error.code !== "storage_limit") {
              showError(error);
              break;
            }
          }
        }
        const applied =
          !accessLost && authorized() && target && uploaded.length > 0 &&
          (await applyFiles(op, target, uploaded.map(({ result }) => result)));
        for (const { entry } of uploaded) {
          const retained = {
            ...entry,
            revision: randomId(),
            sendingUntil: undefined,
          };
          await change(entry, applied ? undefined : retained, () => true);
        }
        if (!accessLost && authorized()) {
          const fresh = await check(op, signal);
          if (fresh.destination === authority.destination) await reveal(op, fresh);
        }
      });
    } finally {
      restored?.cleanup?.();
    }
  }

  async function recheck() {
    if (!restore && !owned.size) return;
    const stamp = sessionStamp();
    const version = generation;
    if (!sessionIsCurrent(stamp)) return;
    if (operation) {
      recheckWhenIdle = true;
      return;
    }
    const pending = knownPending || (await journal.has(scope).catch(() => false));
    if (!pending || version !== generation || !sessionIsCurrent(stamp)) return;
    if (operation) {
      recheckWhenIdle = true;
      return;
    }
    knownPending = true;
    if (!navigator.onLine) return invalidate();
    await run(true, async (op, signal) => {
      const authority = await check(op, signal);
      await reveal(op, authority);
    });
  }

  return {
    watchJournal: () =>
      subscribeToUploadJournal((source) => {
        if (source !== token) void recheck();
      }),
    getSnapshot: () => (sessionIsCurrent(snapshotStamp) ? state : EMPTY_UPLOAD_STATE),
    subscribe(listen: () => void) {
      listeners.add(listen);
      return () => {
        listeners.delete(listen);
      };
    },
    reset,
    invalidate,
    dismiss() {
      errors = [];
      publish();
    },
    start,
    retry: () => resolve(true),
    discard: () => resolve(false),
    recheck,
  };
}

export type UploadRecovery = ReturnType<typeof createUploadRecovery>;
