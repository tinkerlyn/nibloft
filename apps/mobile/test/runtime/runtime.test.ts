import { writeFileSync } from "node:fs";
import { afterAll, expect, test } from "vitest";
import { corpora } from "./corpora";
import { runCase, type RuntimeResult } from "./suite";

const results: RuntimeResult[] = [];
for (const runtimeCase of corpora) {
  test(runtimeCase.name, async () => {
    const result = await runCase(runtimeCase);
    results.push(result);
    expect(result.error).toBeUndefined();
  });
}

afterAll(() => {
  const output = process.env.NIBLOFT_NODE_RUNTIME_RESULT;
  if (output) writeFileSync(output, JSON.stringify({ version: process.version, icu: process.versions.icu, results }));
});
