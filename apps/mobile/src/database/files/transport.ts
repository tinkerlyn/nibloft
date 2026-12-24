import type { ConnectionClient, RequestResult } from "../../connection/client";
import { mobileApiPrefix } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import { mobileFileCellFinalizeResponse, mobileAssetStageResponse, mobileFileCellStartResponse } from "../../reuse/contracts";
import type { AccountIdentity } from "../../connection/types";
import { storageChanged } from "../../policy/member-storage";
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
  // Starting an upload reserves storage and finalizing one uses it. A refusal or a lost reply may mean either.
  const changesStorage = <T>(work: Promise<T>) => work.finally(() => storageChanged(identity));
  return {
    async start(input, signal, beforeSend) {
      const { request } = await remote();
      return parse(mobileFileCellStartResponse, await changesStorage(request(uploads, { method: "POST", body: input, signal, beforeSend })));
    },
    async status({ incarnation, stageId }, signal, beforeSend) {
      const query = new URLSearchParams({ incarnation, stageId });
      return parse(mobileAssetStageResponse, await (await remote()).request(uploads + "?" + query, { signal, beforeSend }));
    },
    async chunk({ incarnation, stageId, offset }, source, signal, beforeSend) {
      const query = new URLSearchParams({ incarnation, stageId, offset: String(offset) });
      return parse(mobileAssetStageResponse, await (await remote()).sendUploadChunk(query.toString(), source, signal, beforeSend));
    },
    async finalize(input, signal, beforeSend) {
      const { request } = await remote();
      // Finalizing copies and hashes the whole file on the server before it answers.
      return parse(
        mobileFileCellFinalizeResponse,
        await changesStorage(request(uploads + "/finalize", { method: "POST", body: input, signal, beforeSend, timeoutMs: 120_000 })),
      );
    },
  };
}
