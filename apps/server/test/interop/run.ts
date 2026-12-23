// Runs the interoperability fixture on its own, for an independent HTTP client (README.md in this folder):
//
//   node --import tsx test/interop/run.ts <new private folder> [--app-host <host> --issuer-host <host>]
//
// It is ready once <folder>/ready.json exists, and stops, deleting what it made, on SIGTERM or SIGINT.

import path from "node:path";
import { parseArguments } from "./hosts.js";

const LIFETIME_MS = 60 * 60_000;

let given: ReturnType<typeof parseArguments>;
try {
  given = parseArguments(process.argv.slice(2));
} catch (err) {
  console.error((err as Error).message);
  process.exit(2);
}
const { dir, hosts } = given;
// The server reads some settings from the environment as it loads: none of the caller's reach it.
for (const name of Object.keys(process.env)) if (name !== "PATH") delete process.env[name];
process.env.TMPDIR = path.resolve(dir);
process.umask(0o077);

const stopped = new Promise<void>((resolve) => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => resolve());
  // One left behind ends by itself.
  setTimeout(resolve, LIFETIME_MS).unref();
});
try {
  const { startInterop } = await import("./server.js");
  const fixture = await startInterop(dir, hosts);
  console.log("Interoperability fixture ready.");
  await stopped;
  await fixture.close();
  console.log("Interoperability fixture stopped.");
  process.exit(0);
} catch (err) {
  console.error(`Interoperability fixture failed: ${(err as Error).message}`);
  process.exit(1);
}
