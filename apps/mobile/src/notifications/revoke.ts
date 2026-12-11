import { installationRevokedSchema, nonceIssuedSchema, parsePushBody, pushSigningBytes, toBase64url } from "./contract";
import { failure, type PushRequest } from "./protocol";

export type RevokeBinding = { sender: string; installationId: string };
export type RevokeResult = { revoked: boolean; retrySeconds: number };

export async function revokeAtRelay(
  relay: PushRequest,
  binding: RevokeBinding,
  key: { read(): Promise<string | null>; sign(bytes: string): Promise<string> },
): Promise<RevokeResult> {
  const nonce = await relay("GET", "/v1/nonce");
  const parsed = parsePushBody(nonceIssuedSchema, nonce.body);
  if (nonce.status !== 200 || !parsed.success || (await key.read()) !== binding.installationId) {
    return { revoked: false, retrySeconds: Math.max(30, failure(nonce).retrySeconds) };
  }
  const body = { instanceHandle: binding.sender, installationId: binding.installationId, nonce: parsed.data.nonce };
  const signature = await key.sign(toBase64url(pushSigningBytes({ action: "app-revoke", body })));
  const response = await relay("POST", "/v1/installation/revoke/app", JSON.stringify(body), signature);
  return {
    revoked: response.status === 200 && parsePushBody(installationRevokedSchema, response.body).success,
    retrySeconds: Math.max(30, failure(response).retrySeconds),
  };
}
