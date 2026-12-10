import { createHmac, createPublicKey, verify } from "node:crypto";
import type { ApnsTarget, PushCrypto } from "@nibloft/mobile-push-contract";

const ed25519Spki = Buffer.from("302a300506032b6570032100", "hex");

export const nodePushCrypto: PushCrypto = {
  ed25519Verify(publicKey, message, signature) {
    const key = createPublicKey({ key: Buffer.concat([ed25519Spki, publicKey]), format: "der", type: "spki" });
    return verify(null, message, key, signature);
  },
  hmacSha256(key, message) {
    return createHmac("sha256", key).update(message).digest();
  },
};

export function keyedScope(key: Uint8Array, parts: readonly string[]): string {
  return createHmac("sha256", key).update(JSON.stringify(parts)).digest("base64url");
}

export function targetScope(key: Uint8Array, target: ApnsTarget): string {
  return keyedScope(key, ["target", target.environment, target.topic, target.deviceToken]);
}
