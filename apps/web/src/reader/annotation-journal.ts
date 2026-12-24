import { ANNOTATION_ID, type FileAnnotation } from "@nibloft/shared";
import type { DraftBinding } from "../team-draft-recovery/client";

export type AnnotationChange = Partial<Pick<FileAnnotation, "color" | "comment" | "anchor">>;
export type SentAnnotation = AnnotationChange & Partial<Pick<FileAnnotation, "kind">>;

export interface AnnotationCheckpoint {
  id: string;
  mine: FileAnnotation | null;
  previous: FileAnnotation | null;
  baseRev: number;
  sameId: boolean;
  patch: AnnotationChange | null;
  unanswered: SentAnnotation[];
  beforeDelete?: { annotation: FileAnnotation; patch: AnnotationChange | null };
  teamDraft?: { binding: DraftBinding; pdfRevision: string };
}

export type AnnotationDestination = {
  attachmentId: string;
  pageId: string;
  workspaceId: string;
  sha: string | null;
  filePage?: boolean;
};

const PREFIX = "nibloft-annotation-drafts:v1:";
export function annotationJournalKey(account: string, instance: string | null, destination: AnnotationDestination, stamp: string) {
  const { attachmentId, pageId, workspaceId, sha } = destination;
  return PREFIX + JSON.stringify([location.origin, instance ?? ["session", stamp], account, workspaceId, pageId, attachmentId, sha]);
}
export const annotationJournalLease = (account: string, destination: AnnotationDestination) => annotationJournalKey(account, null, destination, "");

interface TemporaryJournal {
  before: string | null;
  records: AnnotationCheckpoint[];
}
const temporary = new Map<string, TemporaryJournal>();
const tabLeases = new Set<string>();
const protectTemporary = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  event.returnValue = true;
};

function setTemporary(key: string, value: TemporaryJournal | undefined) {
  if (value) temporary.set(key, value);
  else temporary.delete(key);
  if (temporary.size) window.addEventListener("beforeunload", protectTemporary);
  else window.removeEventListener("beforeunload", protectTemporary);
}

type Binding = { stamp: string; instance: string; canEditAll: boolean };

export function rememberAnnotationBinding(scope: string, value: Binding) {
  try {
    const key = `${scope}:binding`;
    const encoded = JSON.stringify(value);
    if (localStorage.getItem(key) !== encoded) localStorage.setItem(key, encoded);
  } catch {
    // An offline open without a binding remains read-only.
  }
}

export function offlineAnnotationBinding(scope: string, stamp: string) {
  try {
    const raw = localStorage.getItem(`${scope}:binding`);
    if (!raw) return;
    const value = JSON.parse(raw) as Partial<Binding>;
    if (value.stamp === stamp && typeof value.instance === "string" && /^[a-f0-9]{32}$/.test(value.instance) && typeof value.canEditAll === "boolean") {
      return { instance: value.instance, permissions: { canAnnotate: true, canEditAll: value.canEditAll } };
    }
  } catch {
    // A cached binding is only usable when storage can be read.
  }
}

export function hasAnnotationCheckpoint(key: string) {
  return temporary.has(key) || localStorage.getItem(key) !== null;
}

/** Only the file's active editor holds this lease. An unavailable lock keeps this editor read-only. */
export async function acquireAnnotationJournal(key: string, signal: AbortSignal): Promise<(() => void) | null> {
  if (!navigator.locks) {
    if (signal.aborted || tabLeases.has(key)) return null;
    tabLeases.add(key);
    return () => {
      tabLeases.delete(key);
    };
  }
  return new Promise((resolve) => {
    void navigator.locks.request(key, { signal }, () => new Promise<void>((release) => resolve(release))).catch(() => resolve(null));
  });
}

function isCheckpoint(record: AnnotationCheckpoint) {
  const validAnnotation = (annotation: FileAnnotation | null) =>
    annotation === null || (annotation?.id === record.id && typeof annotation.attachmentId === "string" && Array.isArray(annotation.anchor?.pages));
  return (
    !!record &&
    typeof record.id === "string" &&
    ANNOTATION_ID.test(record.id) &&
    Number.isSafeInteger(record.baseRev) &&
    record.baseRev >= 0 &&
    typeof record.sameId === "boolean" &&
    (record.patch === null || (!!record.patch && typeof record.patch === "object")) &&
    Array.isArray(record.unanswered) &&
    record.unanswered.every((sent) => sent && typeof sent === "object") &&
    validAnnotation(record.mine) &&
    validAnnotation(record.previous) &&
    (!record.beforeDelete || (!!record.beforeDelete.annotation && validAnnotation(record.beforeDelete.annotation)))
  );
}

/** Recovery can inspect one approved durable checkpoint without opening or replaying the journal. */
export function readAnnotationCheckpoint(key: string, id: string): AnnotationCheckpoint | undefined {
  if (temporary.has(key)) return;
  const raw = localStorage.getItem(key);
  if (raw === null) return;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return;
  const entries = parsed.filter((record) => record?.id === id);
  if (entries.length === 1 && isCheckpoint(entries[0])) return entries[0];
}

/** Read after verifying the destination. Each replacement commits the full set of pending operations atomically. */
export function openAnnotationJournal(key: string, durable: boolean) {
  let raw: string | null = null;
  let writable = durable;
  let records: AnnotationCheckpoint[] = [];
  if (durable) {
    try {
      raw = localStorage.getItem(key);
      const parsed: unknown = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every(isCheckpoint) || new Set(parsed.map(({ id }) => id)).size !== parsed.length) {
        throw new Error("Invalid annotation journal");
      }
      records = parsed as AnnotationCheckpoint[];
    } catch {
      writable = false;
    }
  }
  const memory = temporary.get(key);
  // A different tab may have replaced the durable copy since this tab hit a storage error.
  if (memory) {
    if (writable && raw !== memory.before) throw new Error("Annotation journal changed while temporary drafts were pending");
    records = memory.records;
  }
  return {
    records,
    temporary: !writable || !!memory,
    save(next: AnnotationCheckpoint[]) {
      if (writable) {
        try {
          if (localStorage.getItem(key) !== raw) throw new Error("Annotation journal changed");
          if (next.length) {
            const value = JSON.stringify(next);
            localStorage.setItem(key, value);
            raw = value;
          } else {
            localStorage.removeItem(key);
            raw = null;
          }
          setTemporary(key, undefined);
          return true;
        } catch {
          // Keep the accepted edits in this tab and tell the user that browser storage did not commit them.
        }
      }
      setTemporary(key, next.length || raw !== null ? { before: raw, records: next } : undefined);
      return false;
    },
  };
}
