import { execFileSync } from "node:child_process";
import type { Reporter, TestModule } from "vitest/node";

/**
 * One line at the end of a run, as its record: the commit, whether the tree had changes, and the counts, with the
 * expected failures (the pinned faults) by name.
 */
export default class RunRecord implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, errors: ReadonlyArray<unknown>, reason: string) {
    const git = (...args: string[]) => {
      try {
        return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim();
      } catch {
        return undefined;
      }
    };
    const commit = git("rev-parse", "--short=12", "HEAD") ?? "unknown";
    const status = git("status", "--porcelain");
    const tree = status === undefined ? "tree unknown" : status ? "tree with changes" : "tree clean";
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    const expected: string[] = [];
    for (const module of modules) {
      for (const test of module.children.allTests()) {
        const state = test.result().state;
        if (state === "passed" && test.options.fails) expected.push(test.fullName);
        else if (state === "passed") passed++;
        else if (state === "failed") failed++;
        else skipped++;
      }
    }
    const names = expected.length
      ? `: ${expected
          .sort()
          .map((name) => `"${name}"`)
          .join("; ")}`
      : "";
    console.log(
      `Run record (${reason}): commit ${commit}, ${tree}; ${passed} passed, ${failed} failed, ${skipped} skipped, ${errors.length} unhandled errors; ${expected.length} expected failures${names}`,
    );
  }
}
