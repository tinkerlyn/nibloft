import type { ConnectionClient, RequestResult } from "../../connection/client";
import { mobileApiPrefix } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import { mobileAssetFinalizeResponse, mobileAssetStageResponse, mobileAssetStartResponse } from "../../reuse/contracts";
import type { AccountIdentity } from "../../connection/types";
import type { UploadTransport } from "./uploads";

const uploads = mobileApiPrefix + "/assets/uploads";

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, result: RequestResult<unknown>): T {
  if (result.notModified) throw new ConnectionError("malformed");
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) throw new ConnectionError("malformed", { status: result.status });
  return parsed.data;
}

/** The device upload routes (docs: apps/server/src/mobile/assets/README.md), on one pinned authorization per call. */
export function uploadTransport(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity): UploadTransport {
  const remote = () => connection.pinAccount(identity);
  return {
    async start(input, signal) {
      return parse(mobileAssetStartResponse, await (await remote()).request(uploads, { method: "POST", body: input, signal }));
    },
    async status({ incarnation, stageId }, signal) {
      const query = new URLSearchParams({ incarnation, stageId });
      return parse(mobileAssetStageResponse, await (await remote()).request(uploads + "?" + query, { signal }));
    },
    async chunk({ incarnation, stageId, offset }, source, signal) {
      const query = new URLSearchParams({ incarnation, stageId, offset: String(offset) });
      return parse(mobileAssetStageResponse, await (await remote()).sendUploadChunk(query.toString(), source, signal));
    },
    async finalize(input, signal) {
      // Finalizing copies and hashes the whole file on the server before it answers.
      return parse(
        mobileAssetFinalizeResponse,
        await (await remote()).request(uploads + "/finalize", { method: "POST", body: input, signal, timeoutMs: 120_000 }),
      );
    },
  };
}
