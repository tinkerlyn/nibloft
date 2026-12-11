import { readFileSync } from "node:fs";
import type { HTTPMethods } from "fastify";

const folder = new URL("../src/mobile/parity/account-admin/", import.meta.url);
const readme = readFileSync(new URL("README.md", folder), "utf8");
export const inventory = [...readme.matchAll(/^\| `([A-Z]+) ([^`]+)` \| (Yes|No) \| (.*?) \| (.*?) \| (.*?) \| \s*([^|]*?)\|/gm)].map(
  ([, method, url, admission, role, stepUp, online, reason]) => ({
    method: method as HTTPMethods | "ALL",
    url: url!,
    key: `${method} ${url}`,
    admitted: admission === "Yes",
    role,
    stepUp: stepUp!.replaceAll("`", ""),
    online,
    reason: reason?.trim(),
  }),
);

const serverRoutes = readFileSync(new URL("routes.md", folder), "utf8");
const databaseRoutes = readFileSync(new URL("../../database/README.md", folder), "utf8");
export const supplementalInventory = [...(serverRoutes + "\n" + databaseRoutes).matchAll(/^\| (`[A-Z]+`(?:, `[A-Z]+`)*) \| `([^`]+)` \| (.*?) \| (.*?) \| (.*?) \| (.*?) \|/gm)].flatMap(
  ([, methods, url, owner, role, online, reason]) =>
    methods!
      .replaceAll("`", "")
      .split(", ")
      .map((method) => ({ method, url, key: `${method} ${url}`, owner, role, online, reason })),
);

export const admittedAccountAdmin = inventory.filter((row) => row.admitted);
export const sensitiveAccountAdmin = new Set(admittedAccountAdmin.filter((row) => row.stepUp !== "No").map((row) => row.key));
