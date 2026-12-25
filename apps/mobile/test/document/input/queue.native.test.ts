import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hasSwift } from "../../ink/swift";
import { compileInput } from "./swift";

it.skipIf(!hasSwift())(
  "the input's queue (Swift): an edit over several blocks that someone else's change touches is refused, any other waiting edit finds its place",
  { timeout: 120_000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "input-swift-"));
    try {
      expect(execFileSync(compileInput(dir, "InputQueueTests.swift"), { encoding: "utf8" })).toContain("all checks passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
