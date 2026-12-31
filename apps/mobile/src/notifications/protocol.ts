import { record } from "../connection/errors";
import type { WireResponse } from "../connection/http";
import { retryAfter } from "../connection/http";
import {
  capabilityReceiptSchema,
  enrollmentErrorSchema,
  eventHandleSchema,
  installationIdSchema,
  parsePushBody,
  pushAlertKindSchema,
  pushKindsOf,
  registrationPrepareSchema,
  type CapabilityReceipt,
  type PushAlertKind,
} from "./contract";

export type PushRequest = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: string, signature?: string) => Promise<WireResponse>;
export const registration = "/registration";
export const categories = pushAlertKindSchema.options;
/** What a server from before the kinds of version 2 lets people choose from. */
export const firstCategories = pushKindsOf(1);

export function failure(response: WireResponse) {
  const parsed = parsePushBody(enrollmentErrorSchema, response.body);
  const retrySeconds = Math.ceil((retryAfter(response.headers) ?? 0) / 1000);
  if (parsed.success) {
    const data = parsed.data;
    return {
      code: data.status,
      retrySeconds: Math.max(retrySeconds, "retryAfterSeconds" in data ? data.retryAfterSeconds : 0),
      relayTime: data.relayTime,
    };
  }
  // S13 uses small status-only envelopes for its own queue and admission errors.
  const value = strictObject(response.body) ?? {};
  return {
    code: Object.keys(value).length === 1 && (value.status === "registration_limit" || value.status === "unavailable") ? value.status : undefined,
    retrySeconds,
  };
}

const responseObject = registrationPrepareSchema.omit({ installationId: true }).passthrough();

function strictObject(body: string) {
  const parsed = parsePushBody(responseObject, body);
  return parsed.success ? parsed.data : undefined;
}

type RegistrationStatus = "unregistered" | "preparing" | "active" | "stale" | "lapsed" | "removing";
export type Registration = {
  status: RegistrationStatus;
  available: boolean;
  categories: PushAlertKind[];
  installationId?: string;
  receipt?: CapabilityReceipt;
  /** The kinds that the relay of this server takes. Absent: the server is from before the kinds of version 2. */
  sends?: PushAlertKind[];
};

export function readRegistration(body: string): Registration | undefined {
  const value = strictObject(body);
  if (!value) return;
  const { status, available, categories: wanted } = value;
  if (
    (status !== "unregistered" && status !== "preparing" && status !== "active" && status !== "stale" && status !== "lapsed" && status !== "removing") ||
    typeof available !== "boolean" ||
    (value.renewAt != null && (typeof value.renewAt !== "number" || !Number.isSafeInteger(value.renewAt) || value.renewAt <= 0)) ||
    Object.keys(value).some((key) => !["status", "available", "categories", "installationId", "receipt", "renewAt", "sends"].includes(key))
  )
    return;
  const parsed = pushAlertKindSchema.array().max(categories.length).safeParse(wanted);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) return;
  // A newer server may name kinds that this app doesn't know.
  const sends = Array.isArray(value.sends) ? { sends: categories.filter((kind) => (value.sends as unknown[]).includes(kind)) } : {};
  if (status === "unregistered") {
    return value.installationId === undefined && value.receipt === undefined && value.renewAt === undefined
      ? { status, available, categories: parsed.data, ...sends }
      : undefined;
  }
  const id = installationIdSchema.safeParse(value.installationId);
  const receipt = capabilityReceiptSchema.safeParse(value.receipt).data;
  if (!id.success || (receipt && receipt.installationId !== id.data) || (!receipt && (status === "active" || value.receipt != null))) return;
  return { status, available, categories: parsed.data, installationId: id.data, receipt, ...sends };
}

/** `databaseId`: the page is a row, which opens as an item of this database. */
export type Destination = { pageId: string; databaseId?: string } & (
  { reminderId: string } | { threadId: string; commentId: string } | { mentionId: string } | { noticeId: string; threadId?: string }
);

export type PendingEvent = {
  eventHandle: string | null;
  kind: PushAlertKind;
  occurredAt: number;
  /** It was put off until later and came back at `occurredAt`. */
  again?: true;
  destination: Destination;
};

export const validResourceId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);

function readEvent(value: unknown): PendingEvent | undefined {
  const { eventHandle, kind, occurredAt, again, destination, ...extra } = record(value);
  if (Object.keys(extra).length || (eventHandle !== null && !eventHandleSchema.safeParse(eventHandle).success)) return;
  const category = pushAlertKindSchema.safeParse(kind);
  if (!category.success || typeof occurredAt !== "number" || !Number.isSafeInteger(occurredAt) || occurredAt <= 0) return;
  if (again !== undefined && (again !== true || kind !== "reminder_due")) return;
  const about = record(destination);
  if (!validResourceId(about.pageId) || Object.values(about).some((id) => !validResourceId(id))) return;
  const names = Object.keys(about)
    .filter((name) => name !== "pageId" && name !== "databaseId")
    .sort()
    .join();
  // What was put off can be of any kind, and comes back as something that is due.
  const allowed: readonly (readonly [string, readonly PushAlertKind[]])[] = [
    ["reminderId", ["reminder_due"]],
    ["mentionId", ["mention"]],
    ["commentId,threadId", ["mention", "comment_reply"]],
    ["noticeId", ["assigned", "watched"]],
    ["noticeId,threadId", ["assigned", "watched"]],
  ];
  if (!allowed.some(([expected, kinds]) => expected === names && (again || kinds.includes(category.data)))) return;
  return { eventHandle: eventHandle as string | null, kind: category.data, occurredAt, ...(again && { again }), destination: about as Destination };
}

/** S13 returns up to 128 events. Each object uses the strict shared parser, while the
 * one-field list envelope can legitimately be larger than its 2 KiB message limit. */
export function readPending(body: string): PendingEvent[] | undefined {
  const prefix = /^[\t\n\r ]*\{[\t\n\r ]*"events"[\t\n\r ]*:[\t\n\r ]*\[/.exec(body);
  if (!prefix) return;
  const events: PendingEvent[] = [];
  let depth = 0;
  let quoted = false;
  let start = prefix[0].length;
  for (let i = start; i < body.length; i++) {
    const char = body[i];
    if (quoted) {
      if (char === "\\") i++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (depth === 0 && (char === "," || char === "]")) {
      const field = body.slice(start, i);
      const empty = char === "]" && events.length === 0 && /^[\t\n\r ]*$/.test(field);
      if (!empty) {
        const event = readResolved(field);
        if (!event || events.length === 128) return;
        events.push(event);
      }
      if (char === "]") return /^[\t\n\r ]*\}[\t\n\r ]*$/.test(body.slice(i + 1)) ? events : undefined;
      start = i + 1;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
  }
}

export const readResolved = (body: string) => readEvent(strictObject(body));
