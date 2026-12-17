import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createLogger, formatLine } from "../src/app/log.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-log-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("log", () => {
  it("writes one line per message, with time and level", () => {
    expect(formatLine("warn", "two\n  lines", new Date(0))).toBe("1970-01-01T00:00:00.000Z WARN  two | lines\n");
  });

  it("appends to <name>.log, creating the folder", () => {
    const dir = path.join(tempDir(), "logs");
    const log = createLogger({ dir, name: "updates", now: () => new Date(0) });
    log.info("first");
    log.error("second");
    expect(fs.readFileSync(path.join(dir, "updates.log"), "utf8")).toBe("1970-01-01T00:00:00.000Z INFO  first\n1970-01-01T00:00:00.000Z ERROR second\n");
  });

  it("keeps at most the current file and one older one", () => {
    const dir = tempDir();
    const log = createLogger({ dir, name: "updates", maxBytes: 200 });
    for (let i = 0; i < 20; i++) log.info(`message number ${i}`);
    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual(["updates.log", "updates.old.log"]);
    for (const file of files) expect(fs.statSync(path.join(dir, file)).size).toBeLessThanOrEqual(200);
    expect(fs.readFileSync(path.join(dir, "updates.log"), "utf8")).toContain("message number 19");
  });

  it("never throws when it can't write", () => {
    const file = path.join(tempDir(), "not-a-folder");
    fs.writeFileSync(file, "");
    const log = createLogger({ dir: file, name: "updates" });
    expect(() => log.info("lost")).not.toThrow();
  });
});
