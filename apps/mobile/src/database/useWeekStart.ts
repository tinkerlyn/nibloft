import { useEffect, useState } from "react";
import { connectionKeychain } from "../../modules/connection-keychain";
import type { AccountIdentity } from "../connection/types";

export function weekStart(value: unknown): 0 | 1 | undefined {
  return value === "sunday" ? 0 : value === "monday" ? 1 : undefined;
}

export function useWeekStart({ issuer, instanceId }: AccountIdentity, online: boolean): 0 | 1 {
  const key = JSON.stringify(["database-week-start", issuer, instanceId]);
  const [cached, setCached] = useState<{ key: string; value: 0 | 1 }>();
  useEffect(() => {
    let current = true;
    const publish = (value: 0 | 1) => {
      if (current) setCached({ key, value });
    };
    void (async () => {
      const previous = weekStart(await connectionKeychain.readCredential(key).catch(() => undefined));
      if (previous !== undefined) publish(previous);
      if (!current || !online) return;
      // The public branding endpoint does not require the device credential.
      const reply = await connectionKeychain.request(key, issuer + "/api/branding", "GET", { accept: "application/json" }, null, 8_000);
      if (!current || "error" in reply || reply.status !== 200) return;
      const value = weekStart(JSON.parse(reply.body)?.branding?.weekStart);
      if (value === undefined) return;
      publish(value);
      await connectionKeychain.writeCredential(key, value === 0 ? "sunday" : "monday");
    })().catch(() => undefined);
    return () => {
      current = false;
    };
  }, [issuer, key, online]);
  return cached?.key === key ? cached.value : 1;
}
