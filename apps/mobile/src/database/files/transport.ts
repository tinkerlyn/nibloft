import type { ConnectionClient, RequestResult } from "../../connection/client";
import { mobileApiPrefix } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import {
  mobileAssetFinalizeResponse,
  mobileAssetStageResponse,
  mobileAssetStartResponse,
  mobileCommentFileFinalizeResponse,
  mobileCommentFileStartResponse,
  mobileFileCellFinalizeResponse,
  mobileFileCellStartResponse,
} from "../../reuse/contracts";
import type { AccountIdentity } from "../../connection/types";
import { storageChanged } from "../../policy/member-storage";
import type { UploadTransport } from "./staged";

const uploads = mobileApiPrefix + "/assets/uploads";

type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

/** An upload is answered by what it is for: one of `schemas`. */
function parse<T>(result: RequestResult<unknown>, ...schemas: Schema<T>[]): T {
  if (result.notModified) throw new ConnectionError("malformed");
  for (const schema of schemas) {
    const parsed = schema.safeParse(result.data);
    if (parsed.success) return parsed.data;
  }
  throw new ConnectionError("malformed", { status: result.status });
}

/** The device upload routes (docs: apps/server/src/mobile/assets/README.md), on one pinned authorization per call. */
export function uploadTransport(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity): UploadTransport {
  const remote = () => connection.pinAccount(identity);
  // Starting an upload reserves storage and finalizing one uses it. A refusal or a lost reply may mean either.
  const changesStorage = <T>(work: Promise<T>) => work.finally(() => storageChanged(identity));
  return {
    async start(input, signal, beforeSend) {
      const { request } = await remote();
      return parse<Awaited<ReturnType<UploadTransport["start"]>>>(
        await changesStorage(request(uploads, { method: "POST", body: input, signal, beforeSend })),
        mobileFileCellStartResponse,
        mobileAssetStartResponse,
        mobileCommentFileStartResponse,
      );
    },
    async status({ incarnation, stageId }, signal, beforeSend) {
      const query = new URLSearchParams({ incarnation, stageId });
      return parse(await (await remote()).request(uploads + "?" + query, { signal, beforeSend }), mobileAssetStageResponse);
    },
    async chunk({ incarnation, stageId, offset }, source, signal, beforeSend) {
      const query = new URLSearchParams({ incarnation, stageId, offset: String(offset) });
      return parse(await (await remote()).sendUploadChunk(query.toString(), source, signal, beforeSend), mobileAssetStageResponse);
    },
    async finalize(input, signal, beforeSend) {
      const { request } = await remote();
      // Finalizing copies and hashes the whole file on the server before it answers.
      return parse<Awaited<ReturnType<UploadTransport["finalize"]>>>(
        await changesStorage(request(uploads + "/finalize", { method: "POST", body: input, signal, beforeSend, timeoutMs: 120_000 })),
        mobileFileCellFinalizeResponse,
        mobileAssetFinalizeResponse,
        mobileCommentFileFinalizeResponse,
      );
    },
  };
}
