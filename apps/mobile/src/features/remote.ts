import type { RequestOptions } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { connection } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { PRODUCT_MANAGEMENT, type PartProgress } from "../reuse/features";

/** What is asked of the server about features, each time because somebody looks at it or switches one. A sync never does. */

async function json(identity: AccountIdentity, path: string, options: RequestOptions) {
  const remote = await connection.pinAccount(identity);
  const answer = await remote.request<unknown>(path, options);
  if (answer.notModified) throw new ConnectionError("malformed");
  return record(answer.data);
}

/** The server knows nothing of the page, or the feature is off there. It doesn't say which. */
export const isNotFound = (error: unknown) => error instanceof ConnectionError && error.details.status === 404;

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export async function readProgress(identity: AccountIdentity, pageId: string, signal: AbortSignal): Promise<PartProgress | null> {
  const { progress } = await json(identity, `/api/features/${PRODUCT_MANAGEMENT}/progress/${encodeURIComponent(pageId)}`, { signal });
  if (progress === null) return null;
  const { databaseId, done, started, total, cancelled } = record(progress);
  if (typeof databaseId !== "string" || !count(done) || !count(started) || !count(total) || !count(cancelled)) throw new ConnectionError("malformed");
  return { databaseId, done, started, total, cancelled };
}

/** A feature that the administrators made available, as an owner of a space sees it. */
export type SwitchedFeature = { id: string; name: string; description: string; enabled: boolean; allowed: boolean; settings: number };

function switches({ features }: Record<string, unknown>): SwitchedFeature[] {
  if (!Array.isArray(features)) throw new ConnectionError("malformed");
  return features.map((entry) => {
    const { id, name, description, enabled, allowed, settings } = record(entry);
    if (typeof id !== "string" || typeof name !== "string" || typeof enabled !== "boolean" || typeof allowed !== "boolean")
      throw new ConnectionError("malformed");
    return { id, name, description: typeof description === "string" ? description : "", enabled, allowed, settings: Array.isArray(settings) ? settings.length : 0 };
  });
}
const path = (spaceId: string) => `/api/workspaces/${encodeURIComponent(spaceId)}/features`;

export const readFeatures = async (identity: AccountIdentity, spaceId: string, signal: AbortSignal) => switches(await json(identity, path(spaceId), { signal }));

/** Says what the switch is to be, so one that arrives twice changes nothing more. The server decides who may. */
export const switchFeature = async (identity: AccountIdentity, spaceId: string, id: string, enabled: boolean, signal: AbortSignal) =>
  switches(await json(identity, `${path(spaceId)}/${encodeURIComponent(id)}`, { method: "PATCH", body: { enabled }, signal }));
