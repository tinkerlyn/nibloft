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
  registrationPrepareSchema,
  type CapabilityReceipt,
  type PushAlertKind,
} from "./contract";

export type PushRequest = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: string, signature?: string) => Promise<WireResponse>;
export const registration = "/registration";
export const categories = pushAlertKindSchema.options;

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
};

export function readRegistration(body: string): Registration | undefined {
  const value = strictObject(body);
  if (!value) return;
  const { status, available, categories: wanted } = value;
  if (
    (status !== "unregistered" && status !== "preparing" && status !== "active" && status !== "stale" && status !== "lapsed" && status !== "removing") ||
    typeof available !== "boolean" ||
    (value.renewAt != null && (typeof value.renewAt !== "number" || !Number.isSafeInteger(value.renewAt) || value.renewAt <= 0)) ||
    Object.keys(value).some((key) => !["status", "available", "categories", "installationId", "receipt", "renewAt"].includes(key))
  )
    return;
  const parsed = pushAlertKindSchema.array().max(categories.length).safeParse(wanted);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) return;
  if (status === "unregistered") {
    return value.installationId === undefined && value.receipt === undefined && value.renewAt === undefined
      ? { status, available, categories: parsed.data }
      : undefined;
  }
  const id = installationIdSchema.safeParse(value.installationId);
  const receipt = capabilityReceiptSchema.safeParse(value.receipt).data;
  if (!id.success || (receipt && receipt.installationId !== id.data) || (!receipt && (status === "active" || value.receipt != null))) return;
  return { status, available, categories: parsed.data, installationId: id.data, receipt };
}

export type Destination =
  { pageId: string; reminderId: string } | { pageId: string; threadId: string; commentId: string } | { pageId: string; mentionId: string };

export type PendingEvent = {
  eventHandle: string | null;
  kind: PushAlertKind;
  occurredAt: number;
  destination: Destination;
};

export const validResourceId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);

function readEvent(value: unknown): PendingEvent | undefined {
  const { eventHandle, kind, occurredAt, destination, ...extra } = record(value);
  if (Object.keys(extra).length || (eventHandle !== null && !eventHandleSchema.safeParse(eventHandle).success)) return;
  const category = pushAlertKindSchema.safeParse(kind);
  if (!category.success || typeof occurredAt !== "number" || !Number.isSafeInteger(occurredAt) || occurredAt <= 0) return;
  const { pageId, reminderId, threadId, commentId, mentionId, ...other } = record(destination);
  if (!validResourceId(pageId) || Object.keys(other).length) return;
  let target: Destination;
  if (kind === "reminder_due" && validResourceId(reminderId) && threadId === undefined && commentId === undefined && mentionId === undefined) {
    target = { pageId, reminderId };
  } else if (kind === "mention" && validResourceId(mentionId) && reminderId === undefined && threadId === undefined && commentId === undefined) {
    target = { pageId, mentionId };
  } else if (kind !== "reminder_due" && validResourceId(threadId) && validResourceId(commentId) && reminderId === undefined && mentionId === undefined) {
    target = { pageId, threadId, commentId };
  } else return;
  return { eventHandle: eventHandle as string | null, kind: category.data, occurredAt, destination: target };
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
