import type { CellValue } from "../../../reuse/database";

export type DraftInput = string | string[];
export type CellDraft = { base: string; input: DraftInput };

export type CellDraftSlot = {
  retainEditor?(): () => void;
  read(): CellDraft | undefined;
  write(draft: CellDraft | null): void;
  fingerprint(value: CellValue): string;
  background(save: () => Promise<void>): Promise<void>;
  copy(text: string): Promise<void>;
};

export function decodeCellDraft(text: string | null): CellDraft | undefined {
  if (text === null) return;
  const entry = JSON.parse(text) as Partial<CellDraft>;
  if (typeof entry?.base === "string" && (typeof entry.input === "string" || (Array.isArray(entry.input) && entry.input.every((item) => typeof item === "string"))))
    return { base: entry.base, input: entry.input };
}
