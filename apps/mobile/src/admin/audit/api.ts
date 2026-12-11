import { ConnectionError } from "../../connection/errors";
import type { AuditAction, AuditEvent } from "../../reuse/admin";
import { readSecurityJson, type AccountRequest } from "../../security/request";
import type { AdminSession } from "../session";

export type AuditFilters = { actorId: string; action: AuditAction | ""; from: string; to: string };
export const emptyFilters: AuditFilters = { actorId: "", action: "", from: "", to: "" };
export type AuditActor = { id: string; name: string; email: string };
export type AuditPage = { events: AuditEvent[]; next: string | null };

const audit = "/api/admin/audit";

function validDate(value: string) {
  if (!value) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value + "T");
}

export function validDates({ from, to }: AuditFilters) {
  return validDate(from) && validDate(to) && (!from || !to || from <= to);
}

export function auditQuery(filters: AuditFilters, before?: string) {
  const params = new URLSearchParams({ tz: String(new Date().getTimezoneOffset()) });
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  if (before) params.set("before", before);
  return params.toString();
}

export function auditApi(request: AccountRequest) {
  return {
    actors: async (signal: AbortSignal) => (await readSecurityJson<{ actors: AuditActor[] }>(request, audit + "/actors", { signal })).actors,
    read: (filters: AuditFilters, signal: AbortSignal, before?: string) =>
      readSecurityJson<AuditPage>(request, audit + "?" + auditQuery(filters, before), { signal }),
  };
}

export async function auditCsv(session: AdminSession, filters: AuditFilters) {
  session.assertOnline();
  const asset = await session.getSmallAsset(audit + "/export?" + auditQuery(filters), { signal: session.signal, timeoutMs: 30_000 });
  if (!/^text\/csv(?:;|$)/i.test(asset.contentType) || !asset.base64) throw new ConnectionError("malformed");
  const decoded = atob(asset.base64);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}
