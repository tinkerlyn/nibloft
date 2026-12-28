import type { MobileDatabaseCommand } from "../../reuse/contracts";

export type PresentationCommand = Extract<MobileDatabaseCommand, { type: "presentation.update" }>;
export type PresentationDraft = Omit<PresentationCommand, "id">;
/** The signed revision that stands for a version of the document. */
export type PresentationRevision = { version: number; revision: string };

export const isPresentationCommand = <C extends { type: string }>(command: C): command is C & PresentationCommand => command.type === "presentation.update";

export const presentationCommandSql = "json_extract(command, '$.type') = 'presentation.update'";

export const presentationRevisionQuery = (databaseId: string) => "/commands/revisions?" + new URLSearchParams({ kind: "presentation", id: databaseId });
