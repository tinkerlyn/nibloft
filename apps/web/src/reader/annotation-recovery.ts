import { ANNOTATION_ID, inkAnchorSchema, type FileInfo } from "@nibloft/shared";
import { randomId } from "../lib/browser";
import { ANNOTATION_HEX } from "../lib/reader";
import { draftTuple, recoveryId, recoveryUnavailable, sameBinding, withRecoverySession, type DraftBinding } from "../team-draft-recovery/client";
import {
  annotationJournalKey,
  annotationJournalLease,
  readAnnotationCheckpoint,
  type AnnotationCheckpoint,
  type AnnotationDestination,
} from "./annotation-journal";
import { centerPath, hasPressure, inkColor, outlinePath, strokeOnScreen, type InkStroke } from "./ink";

const INDEX = "nibloft-pdf-ink-recovery:";
const REVISION = "nibloft-pdf-ink-revision:";
const EVENT = "nibloft-pdf-ink-recovery";
const indexPrefix = (accountId: string) => INDEX + JSON.stringify([accountId]).slice(0, -1) + ",";
const indexKey = (accountId: string, draftRef: string) => INDEX + JSON.stringify([accountId, draftRef]);
const revisionKey = (accountId: string, instanceId: string, kind: "attachment" | "file-page", id: string) =>
  REVISION + JSON.stringify([accountId, instanceId, kind, id]);
const pdfDescriptor = ({ workspaceId, pageId, sha, attachmentId, filePage }: AnnotationDestination) =>
  JSON.stringify([workspaceId, pageId, sha, attachmentId, !!filePage]);
const sha256 = /^[a-f0-9]{64}$/;
const signalChange = () => window.dispatchEvent(new Event(EVENT));

/** A live observation fences old bindings even if this attachment subsequently returns to its former revision. */
export function observeAnnotationPdf(accountId: string, instanceId: string, info: FileInfo, register: boolean) {
  const { file, page, workspace, permissions } = info;
  if (!file?.id || !page?.id || !workspace?.id) return;
  const filePage = page.pageType === "file";
  const descriptor = pdfDescriptor({ attachmentId: file.id, pageId: page.id, workspaceId: workspace.id, sha: file.sha256, filePage });
  const editable =
    file.mimeType === "application/pdf" && permissions?.canAnnotate === true && permissions.canEditAll === true && sha256.test(file.sha256 ?? "");
  updateRevision(revisionKey(accountId, instanceId, "attachment", file.id), descriptor, editable, register);
  if (filePage) updateRevision(revisionKey(accountId, instanceId, "file-page", page.id), descriptor, editable, register);
}

function updateRevision(key: string, descriptor: string, editable: boolean, register: boolean) {
  try {
    const prior = localStorage.getItem(key);
    if (prior === null && (!register || !editable)) return;
    const [before] = JSON.parse(prior ?? "[]") as [string?];
    if (editable && before === descriptor) return;
    if (prior !== null) localStorage.removeItem(key);
    try {
      if (editable) localStorage.setItem(key, JSON.stringify([descriptor, randomId()]));
    } finally {
      if (prior !== null) signalChange();
    }
  } catch {
    // Recovery requires a readable and writable durable record of the PDF version.
  }
}

export function annotationPdfRevision(accountId: string, instanceId: string, destination: AnnotationDestination) {
  try {
    const exact = pdfDescriptor(destination);
    const read = (kind: "attachment" | "file-page", id: string) => {
      const [descriptor, revision] = JSON.parse(localStorage.getItem(revisionKey(accountId, instanceId, kind, id)) ?? "[]") as unknown[];
      if (descriptor === exact && typeof revision === "string" && ANNOTATION_ID.test(revision)) return revision;
    };
    const attachment = read("attachment", destination.attachmentId);
    if (!attachment || !destination.filePage) return attachment;
    const page = read("file-page", destination.pageId);
    if (page) return `${attachment}/${page}`;
  } catch {
    // A missing or unreadable version cannot authorize a recovery batch.
  }
}

type PdfInkIndex = NonNullable<AnnotationCheckpoint["teamDraft"]> & { id: string; destination: AnnotationDestination; digest: string };

function findIndex(accountId: string, key: string, raw: string | null): PdfInkIndex | undefined {
  if (!raw) return;
  try {
    const index = JSON.parse(raw) as PdfInkIndex;
    const binding = draftTuple(index.binding);
    const { destination, id, pdfRevision, digest } = index;
    if (
      key === indexKey(accountId, binding.draftRef) &&
      ANNOTATION_ID.test(id) &&
      sha256.test(digest) &&
      recoveryId(destination?.pageId) &&
      recoveryId(destination?.attachmentId) &&
      typeof pdfRevision === "string" &&
      destination.workspaceId === binding.workspaceId &&
      sha256.test(destination.sha ?? "") &&
      annotationPdfRevision(accountId, binding.instanceId, destination) === pdfRevision
    )
      return index;
  } catch {
    // A malformed index is ineligible.
  }
}

export function listPdfInkDrafts(accountId: string) {
  const drafts: DraftBinding[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(indexPrefix(accountId))) continue;
    const index = findIndex(accountId, key, localStorage.getItem(key));
    if (index) drafts.push(draftTuple(index.binding));
  }
  return drafts;
}

export function subscribePdfInkDrafts(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(INDEX) || event.key.startsWith(REVISION)) listener();
  };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", storage);
  };
}

export function forgetPdfInkDraft(accountId: string, binding: DraftBinding) {
  try {
    const key = indexKey(accountId, binding.draftRef);
    if (localStorage.getItem(key) === null) return;
    localStorage.removeItem(key);
    signalChange();
  } catch {
    // Release still requires the live journal to contain the exact immutable checkpoint.
  }
}

function isolatedStroke(entry: AnnotationCheckpoint, accountId: string, destination: AnnotationDestination) {
  const { mine } = entry;
  if (
    entry.baseRev !== 0 ||
    !entry.sameId ||
    entry.previous ||
    entry.patch ||
    entry.beforeDelete ||
    !mine ||
    mine.id !== entry.id ||
    mine.attachmentId !== destination.attachmentId ||
    mine.kind !== "ink" ||
    mine.rev !== 0 ||
    mine.createdBy !== accountId ||
    mine.updatedBy !== accountId ||
    mine.comment !== null ||
    mine.fileSha !== null ||
    mine.deletedAt !== null
  )
    return;
  const result = inkAnchorSchema.safeParse(mine.anchor);
  if (!result.success || Object.keys(mine.anchor).length !== 3 || result.data.native || result.data.strokes.length !== 1) return;
  const [page] = mine.anchor.pages;
  const [stroke] = result.data.strokes;
  if (!page || Object.keys(page).length !== 1 || page.page !== mine.page || !stroke || !["pen", "highlighter"].includes(stroke.tool)) return;
  const [original] = (mine.anchor as { strokes: InkStroke[] }).strokes;
  if (!original || Object.keys(original).length !== 4) return;
  const put = JSON.stringify({ kind: mine.kind, color: mine.color, comment: mine.comment, anchor: mine.anchor });
  if (entry.unanswered.length > 1 || entry.unanswered.some((attempt) => JSON.stringify(attempt) !== put)) return;
  return { stroke, exact: JSON.stringify(mine) };
}

export function isIsolatedPdfInk(entry: AnnotationCheckpoint, accountId: string, destination: AnnotationDestination) {
  return !!isolatedStroke(entry, accountId, destination);
}

async function digestOf(exact: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(exact));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Index only the already committed new stroke. The annotation and all of its original journal state stay in place. */
export async function sealPdfInkDraft(accountId: string, destination: AnnotationDestination, entry: AnnotationCheckpoint, current: () => boolean) {
  const proof = entry.teamDraft;
  if (!proof) return;
  try {
    const captured = isolatedStroke(entry, accountId, destination);
    if (!captured) return;
    const digest = await digestOf(captured.exact);
    const index: PdfInkIndex = { ...proof, id: entry.id, destination, digest };
    const stored = checkpoint(accountId, index);
    if (!current() || stored?.exact !== captured.exact || annotationPdfRevision(accountId, proof.binding.instanceId, destination) !== proof.pdfRevision) return;
    localStorage.setItem(indexKey(accountId, proof.binding.draftRef), JSON.stringify(index));
    signalChange();
  } catch {
    // An unsealed draft remains in the ordinary journal and needs ordinary access restoration.
  }
}

function checkpoint(accountId: string, index: PdfInkIndex) {
  const key = annotationJournalKey(accountId, index.binding.instanceId, index.destination, "");
  const entry = readAnnotationCheckpoint(key, index.id);
  if (entry?.teamDraft?.pdfRevision === index.pdfRevision && sameBinding(entry.teamDraft.binding, index.binding)) {
    return isolatedStroke(entry, accountId, index.destination);
  }
}

function pdfInkSvg(stroke: InkStroke) {
  const { width, points } = strokeOnScreen(stroke, { width: 1000, height: 1000 }, 0);
  const left = Math.min(...points.map(({ x }) => x));
  const top = Math.min(...points.map(({ y }) => y));
  const padding = Math.max(width, 1);
  const local = points.map(({ x, y, pressure }) => ({ x: x - left + padding, y: y - top + padding, pressure }));
  const w = Math.max(...local.map(({ x }) => x)) + padding;
  const h = Math.max(...local.map(({ y }) => y)) + padding;
  const color = inkColor(stroke.color, ANNOTATION_HEX);
  const path =
    stroke.tool === "pen" && hasPressure(local)
      ? `<path d="${outlinePath(local, width)}" fill="${color}"/>`
      : `<path d="${centerPath(local)}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" opacity="${stroke.tool === "highlighter" ? 0.4 : 1}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">${path}</svg>`;
}

function indexedDraft(accountId: string, binding: DraftBinding) {
  const key = indexKey(accountId, binding.draftRef);
  const raw = localStorage.getItem(key);
  const index = findIndex(accountId, key, raw);
  if (!index || !sameBinding(index.binding, binding)) throw recoveryUnavailable();
  return { index, raw };
}

export function askAboutPdfInk(accountId: string, binding: DraftBinding, signal: AbortSignal, action: "request" | "check") {
  return withRecoverySession(accountId, signal, async (session) => {
    const { raw } = indexedDraft(accountId, binding);
    const state = await (action === "check" ? session.check(binding) : session.request(binding).then(() => "requested" as const));
    if (indexedDraft(accountId, binding).raw !== raw) throw recoveryUnavailable();
    return state;
  });
}

export function recoverPdfInk(accountId: string, binding: DraftBinding, signal: AbortSignal, save: (svg: string) => void) {
  return withRecoverySession(accountId, signal, async (session) => {
    const { index, raw } = indexedDraft(accountId, binding);
    const state = await session.check(binding);
    if (state !== "approved") return state;
    if (!navigator.locks) throw recoveryUnavailable();
    const lease = annotationJournalLease(accountId, index.destination);
    // The active editor owns this same lease. Recovery never opens it or waits for it to change underneath a decision.
    return navigator.locks.request(lease, { ifAvailable: true }, async (lock) => {
      session.assertCurrent();
      if (!lock || indexedDraft(accountId, binding).raw !== raw) throw recoveryUnavailable();
      const draft = checkpoint(accountId, index);
      if (!draft || (await digestOf(draft.exact)) !== index.digest) throw recoveryUnavailable();
      const svg = pdfInkSvg(draft.stroke);
      await session.verify();
      const final = await session.check(binding);
      if (final !== "approved") return final;
      if (indexedDraft(accountId, binding).raw !== raw || checkpoint(accountId, index)?.exact !== draft.exact) throw recoveryUnavailable();
      session.assertCurrent();
      save(svg);
      return "saved" as const;
    });
  });
}
