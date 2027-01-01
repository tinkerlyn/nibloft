import type { CellValue, RelatedRow } from "@nibloft/shared";
import { browserPref } from "./browserPref";
import type { NewItemRequest } from "./newItem";

/**
 * What is half written in the "New item" window: kept in this browser for each account until it is saved or discarded, so
 * that closing the window loses nothing. Chosen files are kept while the page is open; after that their names are.
 */
export interface NewItemDraft {
  databaseId?: string;
  title: string;
  text: string;
  /** Absent: the one that fits the project and type. Null: a blank item. */
  templateId?: string | null;
  /** The cells the person chose, by property id; null for one they emptied. */
  values: Record<string, CellValue>;
  /** Titles of the rows chosen in relation cells, by id. */
  related: Record<string, RelatedRow>;
  /** Names of the chosen files, by the file column, or "" for the item's own. */
  files: Record<string, string[]>;
  /** The values are only what "Create another" took over: nothing half written, so it isn't kept once the window closes. */
  carried?: true;
  /** What was half written when the window was opened with something else. It comes back after this one. */
  kept?: NewItemDraft;
}

export const emptyDraft = (databaseId?: string): NewItemDraft => ({ databaseId, title: "", text: "", values: {}, related: {}, files: {} });

export const isEmptyDraft = ({ title, text, values, carried, files, kept }: NewItemDraft) =>
  !title.trim() && !text.trim() && (carried || !Object.keys(values).length) && !Object.values(files).some((names) => names.length) && !kept;

const drafts = browserPref("nt-new-item:");
const uses = browserPref("nt-new-item-use:");

const parse = <T>(raw: string | null): Partial<T> => {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    return value && typeof value === "object" ? (value as Partial<T>) : {};
  } catch {
    return {};
  }
};

const readDraft = (userId: string): NewItemDraft => ({ ...emptyDraft(), ...parse<NewItemDraft>(drafts.get(userId)) });

export function saveDraft(userId: string, draft: NewItemDraft) {
  // An empty one isn't kept: the database is remembered with the others.
  drafts.set(userId, isEmptyDraft(draft) ? null : JSON.stringify(draft));
}

/** The draft the window starts with. What it is asked to start from sets aside what was half written. */
export function openedDraft(userId: string, request: NewItemRequest): NewItemDraft {
  const stored = readDraft(userId);
  const databaseId = request.databaseId ?? stored.databaseId;
  // Made from a place, it is about that place, also where nothing of it could be taken over.
  if (!request.title && !request.text && !request.values && !request.onCreated) return { ...stored, databaseId };
  const asked = { ...emptyDraft(databaseId), title: request.title ?? "", text: request.text ?? "", values: request.values ?? {} };
  return isEmptyDraft(stored) ? asked : { ...asked, kept: stored };
}

interface Use {
  /** Databases items were made in, the last one first. */
  recent: string[];
  another: boolean;
}

export const readUse = (userId: string): Use => ({ recent: [], another: false, ...parse<Use>(uses.get(userId)) });

export const rememberUse = (userId: string, change: { databaseId?: string; another?: boolean }) => {
  const now = readUse(userId);
  const { databaseId, another = now.another } = change;
  const recent = databaseId ? [databaseId, ...now.recent.filter((id) => id !== databaseId)].slice(0, 10) : now.recent;
  uses.set(userId, JSON.stringify({ recent, another }));
};

/** The chosen files themselves, which a browser's storage doesn't hold: by account, then as `files` of the draft. */
const chosen = new Map<string, Record<string, File[]>>();
export const chosenFiles = (userId: string) => chosen.get(userId) ?? {};
export const keepFiles = (userId: string, files: Record<string, File[]>) => void chosen.set(userId, files);
