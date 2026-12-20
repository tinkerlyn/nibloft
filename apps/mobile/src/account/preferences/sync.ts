import { mobileCommandResultsSchema, mobileCommandRevisionSchema, type MobileCommandOutcome } from "../../reuse/account";
import { ConnectionError, record } from "../../connection/errors";
import { mobileApiPrefix, type RequestOptions, type RequestResult } from "../../connection/client";
import type { ObservedPreferences } from "./model";
import type { PreferenceQueue, QueuedPreference } from "./queue";

export type AccountRequest = (path: string, options?: RequestOptions) => Promise<RequestResult<unknown>>;

export async function accountJson(request: AccountRequest, path: string, options?: RequestOptions) {
  const result = await request(path, options);
  if (result.notModified || result.data === undefined) throw new ConnectionError("malformed");
  return result.data;
}

const revisionField = mobileCommandRevisionSchema.shape.fields.valueType;
const revisionEnvelope = mobileCommandRevisionSchema.omit({ fields: true });

type WirePreference = Pick<QueuedPreference, "command" | "field" | "incarnation">;

export function preferenceApi(request: AccountRequest) {
  async function sendBatch(items: readonly WirePreference[], signal?: AbortSignal): Promise<MobileCommandOutcome[]> {
    const incarnation = items[0]!.incarnation;
    const response = await accountJson(request, `${mobileApiPrefix}/commands`, {
      method: "POST",
      body: { incarnation, commands: items.map((item) => item.command) },
      signal,
    });
    const parsed = mobileCommandResultsSchema.safeParse(response);
    if (
      !parsed.success ||
      parsed.data.incarnation !== incarnation ||
      parsed.data.outcomes.length !== items.length ||
      parsed.data.outcomes.some((outcome, index) => {
        if (outcome.id !== items[index]?.command.id) return true;
        const target = outcome.outcome === "applied" ? outcome.target : outcome.outcome === "conflicted" ? outcome.current : undefined;
        return !!target && (target.id !== "preferences" || !target.fields[items[index]!.field]);
      })
    )
      throw new ConnectionError("malformed");
    return parsed.data.outcomes;
  }

  return {
    async read(signal?: AbortSignal): Promise<ObservedPreferences> {
      const session = record(record(await accountJson(request, `${mobileApiPrefix}/sessions/current`, { signal })).session);
      if (typeof session.id !== "string" || !session.id) throw new ConnectionError("malformed");
      const response = record(await accountJson(request, `${mobileApiPrefix}/account/preferences`, { signal }));
      const { fields: rawFields, ...rawEnvelope } = response;
      const envelope = revisionEnvelope.safeParse(rawEnvelope);
      if (!envelope.success || envelope.data.id !== "preferences") throw new ConnectionError("malformed");
      const { incarnation, ...target } = envelope.data;
      const fields = Object.fromEntries(
        Object.entries(record(rawFields)).flatMap(([field, value]) => {
          const parsed = revisionField.safeParse(value);
          return parsed.success ? [[field, parsed.data] as const] : [];
        }),
      );
      return { lineage: session.id, incarnation, target: { ...target, fields } };
    },
    sendBatch,
    async send(item: WirePreference, signal?: AbortSignal) {
      return (await sendBatch([item], signal))[0]!;
    },
  };
}

function isReset(error: unknown) {
  return error instanceof ConnectionError && error.details.serverCode === "commands_reset";
}

const commandValidationCodes = new Set(["invalid_input", "invalid_request", "malformed", "validation"]);
const commandHttpFailures: Readonly<Record<number, ReadonlySet<string>>> = {
  400: commandValidationCodes,
  409: new Set([...commandValidationCodes, "conflict"]),
  413: new Set(["payload_too_large", "too_large"]),
  422: new Set([...commandValidationCodes, "unprocessable_entity"]),
};

function canIsolate(error: unknown) {
  if (!(error instanceof ConnectionError)) return false;
  const { status, serverCode } = error.details;
  if (status === 401 || status === 403 || status === 426) return false;
  if (error.code === "invalid_request" || error.code === "malformed" || error.code === "response_too_large" || error.code === "request_too_large") return true;
  if (error.code !== "api_error" || status === undefined) return false;
  // HTTP alone is specific enough for a conflict, size limit, or unprocessable
  // request. A generic 400 needs a known validation code from the server.
  return serverCode === undefined ? status === 409 || status === 413 || status === 422 : commandHttpFailures[status]?.has(serverCode) === true;
}

export class PreferenceRetryNeeded extends Error {}

export class PreferenceSync {
  private flight?: Promise<void>;
  private version?: string;
  constructor(
    private readonly store: PreferenceQueue,
    private readonly api: ReturnType<typeof preferenceApi>,
  ) {}

  run(signal?: AbortSignal, version = "test") {
    this.version = version;
    this.flight ??= this.drain(signal).finally(() => {
      this.flight = undefined;
    });
    return this.flight;
  }

  private async drain(signal?: AbortSignal) {
    while (this.version !== undefined && !signal?.aborted) {
      const version = this.version;
      this.version = undefined;
      try {
        await this.reconcile(version, signal);
      } catch (error) {
        if (!isReset(error)) throw error;
        await this.store.refresh(() => this.api.read(signal));
        // Retry against the new signed bases on the scheduled pass.
        throw new PreferenceRetryNeeded();
      }
    }
  }

  private async reconcile(version: string, signal?: AbortSignal) {
    await this.store.refresh(() => this.api.read(signal));
    await this.store.adoptDeviceReader?.();
    await this.store.retryParked(version);
    const deferred = new Set<string>();
    let sent = false;
    for (;;) {
      const batch = (await this.store.readyBatch()).filter((item) => !deferred.has(item.command.id));
      if (!batch.length || signal?.aborted) break;
      await this.send(batch, version, deferred, signal);
      sent = true;
    }
    // A replay receipt can predate a subsequent web edit. Read the current server values after draining.
    if (sent) await this.store.refresh(() => this.api.read(signal));
    if (deferred.size) throw new PreferenceRetryNeeded();
  }

  private async send(batch: QueuedPreference[], version: string, deferred: Set<string>, signal?: AbortSignal) {
    let outcomes: MobileCommandOutcome[];
    try {
      outcomes = await this.api.sendBatch(batch, signal);
    } catch (error) {
      if (isReset(error) || !canIsolate(error)) throw error;
      if (batch.length === 1) await this.store.park(batch[0]!, version);
      else for (const item of batch) await this.send([item], version, deferred, signal);
      return;
    }
    for (const [index, outcome] of outcomes.entries()) await this.apply(batch[index]!, outcome, version, deferred, signal);
  }

  private async apply(item: QueuedPreference, outcome: MobileCommandOutcome, version: string, deferred: Set<string>, signal?: AbortSignal) {
    if (outcome.outcome === "blocked" && outcome.reason !== "dependency_missing") {
      await this.store.park(item, version);
      return;
    }
    if ((await this.store.acknowledge(item, outcome)) === "refresh") {
      await this.store.refresh(() => this.api.read(signal));
      await this.store.acknowledge(item, outcome, true);
    }
    if (outcome.outcome === "blocked" || (outcome.outcome === "refused" && outcome.reason === "clock_skew")) deferred.add(item.command.id);
  }
}

export function preferenceCommandId(now: number, random: Uint8Array) {
  const bytes = Uint8Array.from(random);
  let millis = now;
  for (let index = 5; index >= 0; index--) {
    bytes[index] = millis % 256;
    millis = Math.floor(millis / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
