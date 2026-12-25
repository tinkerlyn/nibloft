import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { BatchMember, Selection } from "../../../src/document/input/protocol";

/** Compiles `test`, a file of top-level statements, with the document input's sources that need no UIKit. */
export function compileInput(dir: string, test: string) {
  const root = join(import.meta.dirname, "..", "..", "..");
  const binary = join(dir, "input");
  // Top-level statements must live in main.swift when compiling several files.
  const main = join(dir, "main.swift");
  copyFileSync(join(import.meta.dirname, test), main);
  const files = ["InputProtocol.swift", "OptimisticScratch.swift", "InputQueue.swift", "InputCode.swift"].map((source) =>
    join(root, "modules/document-input/ios", source),
  );
  execFileSync("xcrun", ["swiftc", "-o", binary, ...files, join(import.meta.dirname, "InputScreen.swift"), main], { stdio: "pipe" });
  return binary;
}

/** What the input answers to a command of InputScreenMain.swift: the batch it sent, if any, and what it refused. */
export interface InputAnswer {
  revision: number;
  edits: BatchMember[];
  asked: number[];
  refusals: string[];
  selection?: Selection;
  busy: boolean;
  /** What a copy of the selection puts on the pasteboard. */
  copied?: string;
}

/** The input as the iPad runs it, without UIKit, as a process that takes one command at a time. */
export function startInput() {
  const dir = mkdtempSync(join(tmpdir(), "input-swift-"));
  const child = spawn(compileInput(dir, "InputScreenMain.swift"), { stdio: ["pipe", "pipe", "inherit"] });
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async ask(command: object): Promise<InputAnswer> {
      child.stdin.write(`${JSON.stringify(command)}\n`);
      const { value, done } = await answers.next();
      if (done) throw new Error("The input ended");
      return JSON.parse(value as string) as InputAnswer;
    },
    stop() {
      child.stdin.end();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
