import { createHmac, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { pushSigningBytes, type PushCrypto, type PushSigningInput } from "../src/index.js";
import ed25519 from "./fixtures/ed25519.json";

/** Node primitives, as the relay and the server supply them. */
export const nodeCrypto: PushCrypto = {
  ed25519Verify(publicKey, message, signature) {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey).toString("base64url") }, format: "jwk" });
    return verify(null, message, key, signature);
  },
  hmacSha256: (key, message) => new Uint8Array(createHmac("sha256", key).update(message).digest()),
};

/** Raw Node verification with no contract rule, to show what the rule prevents. */
export function rawNodeVerify(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
    return verify(null, message, key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

export type SeedName = keyof typeof ed25519.seeds;

export function privateKey(seed: string) {
  return createPrivateKey({ key: Buffer.from("302e020100300506032b657004220420" + seed, "hex"), format: "der", type: "pkcs8" });
}

export function signWith(name: SeedName, input: PushSigningInput): string {
  return sign(null, pushSigningBytes(input), privateKey(ed25519.seeds[name])).toString("base64url");
}

export const b64u = (bytes: Uint8Array | number[]) => Buffer.from(bytes).toString("base64url");
