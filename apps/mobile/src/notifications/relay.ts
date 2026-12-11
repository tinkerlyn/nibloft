import { exchangeHttp, type WireTransport } from "../connection/http";
import { MAX_PUSH_BODY_BYTES, negotiatePushContract, parsePushBody, pushVersionRangeSchema } from "./contract";
import type { PushRequest } from "./protocol";

export function relayTransport(origin: string, transport: WireTransport): PushRequest {
  return async (method, path, body, signature) => {
    const url = new URL(origin);
    if (
      url.protocol !== "https:" ||
      url.origin !== origin ||
      !/^\/(?:discovery|v1\/(?:nonce|enrollment\/(?:start|proof)|installation\/revoke\/app))$/.test(path)
    ) {
      throw new Error("Invalid push relay configuration");
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (signature !== undefined) headers["nibloft-push-signature"] = signature;
    return exchangeHttp(transport, { url: origin + path, method, headers, body, timeoutMs: 4800, maxResponseBytes: MAX_PUSH_BODY_BYTES });
  };
}

export async function compatibleRelay(relay: PushRequest) {
  const response = await relay("GET", "/discovery");
  const parsed = parsePushBody(pushVersionRangeSchema, response.body);
  return response.status === 200 && parsed.success && negotiatePushContract(parsed.data).state === "compatible";
}
