import { readFileSync } from "node:fs";

const readme = readFileSync(new URL("../src/mobile/parity/content-admin/README.md", import.meta.url), "utf8");

export const contentInventory = [
  ...readme.matchAll(/^\| ((GET|POST|PUT|PATCH|DELETE) (\/api\/[^ |]+)) \| ([^|]+?) \| ([^|]+?) \| (Online|Queued|—) \| ([^|]+?) \| ([^|]+?) \|$/gm),
].map(([, browser, method, browserUrl, device, role, online, body, deviceBehavior]) => ({
  browser: browser!,
  method: method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  browserUrl: browserUrl!,
  device: device === "Same" ? browser! : device === "—" ? null : device!,
  role: role!,
  online: online === "Online",
  body: body!,
  deviceBehavior: deviceBehavior!,
}));

export const admittedContent = new Set(contentInventory.flatMap((row) => row.device ?? []));
