import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const source = fileURLToPath(new URL("../src/timer-review.js", import.meta.url));
const committed = new URL("../src/timer-review.d.ts", import.meta.url);
const directory = mkdtempSync(join(tmpdir(), "nibloft-timer-types-"));
try {
  execFileSync(process.execPath, [
    require.resolve("typescript/bin/tsc"), "--allowJs", "--checkJs", "--strict", "--skipLibCheck", "--target", "ES2022",
    "--declaration", "--emitDeclarationOnly", "--newLine", "lf", "--outDir", directory, source,
  ], { stdio: "inherit" });
  const generated = readFileSync(join(directory, "timer-review.d.ts"), "utf8");
  if (process.argv[2] === "--write") writeFileSync(committed, generated);
  else if (generated !== readFileSync(committed, "utf8")) {
    console.error("Timer review declarations differ from the JavaScript. Run node scripts/check-timer-review-types.mjs --write in packages/shared.");
    process.exitCode = 1;
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
