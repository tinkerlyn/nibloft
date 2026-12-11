import { readFileSync } from "node:fs";

const readme = readFileSync(new URL("../src/mobile/parity/space-admin/README.md", import.meta.url), "utf8");

export const spaceAdminInventory = [...readme.matchAll(/^\| ([A-Z]+(?:, [A-Z]+)*) \| `([^\x60]+)` \| (Device|Public|Setup attempt) \|/gm)].flatMap(
  ([, methods, url, mode]) => methods!.split(", ").map((method) => ({ method, url: url!, key: `${method} ${url}`, mode })),
);
