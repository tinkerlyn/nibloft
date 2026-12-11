import Constants from "expo-constants";
import { apnsRouteSchema, type ApnsRoute } from "./contract";
import { record } from "../connection/errors";
import type { ServerProfile } from "../connection/types";

export type PushConfig = ApnsRoute & { relayOrigin: string };

export function readPushConfig(input: unknown): PushConfig | undefined {
  const { relayOrigin, topic, environment } = record(input);
  const route = apnsRouteSchema.safeParse({ topic, environment });
  if (typeof relayOrigin !== "string" || !route.success) return;
  try {
    const url = new URL(relayOrigin);
    if (url.protocol === "https:" && url.origin === relayOrigin) return { ...route.data, relayOrigin };
  } catch {
    // Invalid build configuration disables the relay.
  }
}

export const pushConfig = readPushConfig(Constants.expoConfig?.extra?.push);

export function supportsPush(profile: ServerProfile | undefined, config: PushConfig | undefined): boolean {
  const operations = profile?.descriptor.operations.push;
  return !!config && operations?.registration === true && operations.contractVersion === 1 && operations.relayOrigin === config.relayOrigin;
}
