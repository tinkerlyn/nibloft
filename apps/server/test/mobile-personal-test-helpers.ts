import { randomBytes } from "node:crypto";
import { mobilePersonalCommandSchema, type MobilePersonalCommand, type MobilePersonalFrame } from "@nibloft/shared";

export const prefix = "/api/mobile/v1/personal";

export function uuidAt(time = Date.now()) {
  const clock = time.toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
}

export function edit<T extends MobilePersonalCommand["type"]>(
  type: T,
  payload: Extract<MobilePersonalCommand, { type: T }>["payload"],
  base: MobilePersonalCommand["base"] = {},
  id = uuidAt(),
  dependsOn: string[] = [],
) {
  return mobilePersonalCommandSchema.parse({ type, payload, base, dependsOn, id }) as Extract<MobilePersonalCommand, { type: T }>;
}

export function fingerprint(frames: MobilePersonalFrame[]) {
  return Buffer.concat(frames.map((frame) => Buffer.from(frame.fingerprint, "base64url"))).toString("base64url");
}
