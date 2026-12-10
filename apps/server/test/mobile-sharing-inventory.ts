import { readFileSync } from "node:fs";
import type { HTTPMethods } from "fastify";

const readme = readFileSync(new URL("../src/mobile/parity/sharing/README.md", import.meta.url), "utf8");

export const sharingInventory = [...readme.matchAll(/^\| ([A-Z]+(?:, [A-Z]+)*) \| `([^`]+)` \| (Yes|No) \| (.*?) \| (.*?) \| (.*?) \|/gm)].flatMap(
  ([, methods, url, device, role, online, reason]) =>
    methods!.split(", ").map((method) => ({
      method: method as HTTPMethods,
      url: url!,
      key: `${method} ${url}`,
      admitted: device === "Yes",
      role,
      online,
      reason,
    })),
);

export const admittedSharing = sharingInventory.filter((row) => row.admitted);

export function isSharingRoute(url: string) {
  return (
    /^\/api\/(?:groups|public|forms|invitations)(?:\/|$)/.test(url) ||
    /^\/api\/buttons\/(?:public|run)/.test(url) ||
    /^\/api\/admin\/(?:groups|guests|invitations)(?:\/|$)/.test(url) ||
    /^\/api\/pages\/(?:shared$|:id\/(?:[^/]*(?:share|guest|public|invit)))/.test(url) ||
    /^\/api\/workspaces\/:id\/(?:groups|members)(?:\/|$)/.test(url) ||
    /^\/api\/users(?:\/(?:lookup)?)?$/.test(url)
  );
}
