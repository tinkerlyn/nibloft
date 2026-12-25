import type { Replica } from "../../../src/storage";

type Places = Record<string, string[]>;
export function updateTexts(bytes: Uint8Array): string[] | undefined;
export function replicaTokens(replica: Replica, tokens: readonly string[]): Promise<Places>;
export function fileTokens(directory: string, tokens: readonly string[]): Places;
export function walTokens(directory: string, tokens: readonly string[]): Places;
export function keptAnywhere(ipad: { replica: Replica; directory: string }, tokens: readonly string[]): Promise<Places>;
