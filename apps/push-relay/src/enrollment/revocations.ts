import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { instanceHandleSchema } from "@nibloft/mobile-push-contract";
import { EnrollmentUnavailable } from "../delivery/types.js";

export type RevocationLog = { event: "revocation_policy_unavailable"; path: string; cause: string };

/** Operator policy shared by all clients of this relay database. Entries are public instance keys. */
export class RevocationList {
  private snapshot?: { stamp: string; keys: ReadonlySet<string> };
  private lastFailure?: string;

  constructor(
    private readonly path: string,
    private readonly log: (event: RevocationLog) => void,
  ) {
    this.keys();
  }

  keys(): ReadonlySet<string> {
    let stage: "stat" | "read" | "json" | "schema" = "stat";
    try {
      const { dev, ino, ctimeNs, mtimeNs, size } = statSync(this.path, { bigint: true });
      const stamp = `${dev}:${ino}:${ctimeNs}:${mtimeNs}:${size}`;
      if (this.snapshot?.stamp !== stamp) {
        stage = "read";
        const raw = readFileSync(this.path, "utf8");
        stage = "json";
        const value: unknown = JSON.parse(raw);
        stage = "schema";
        if (!Array.isArray(value) || !value.every((item) => instanceHandleSchema.safeParse(item).success)) {
          throw new Error("Invalid policy format");
        }
        this.snapshot = { stamp, keys: new Set<string>(value) };
      }
      this.lastFailure = undefined;
      return this.snapshot.keys;
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "I/O error";
      const cause = stage === "json" ? "invalid JSON" : stage === "schema" ? "expected an array of public instance keys" : `${stage}: ${code}`;
      if (this.lastFailure !== cause) {
        this.lastFailure = cause;
        try {
          this.log({ event: "revocation_policy_unavailable", path: this.path, cause });
        } catch {
          // A log sink failure cannot change the policy decision.
        }
      }
      throw new EnrollmentUnavailable(cause);
    }
  }

  has(instanceHandle: string): boolean {
    return this.keys().has(instanceHandle);
  }

  /** Called with the relay's SQLite write lock held, so concurrent operator actions do not lose entries. */
  add(handles: readonly string[]) {
    const previous = this.keys();
    const next = new Set([...previous, ...handles]);
    if (next.size === previous.size) return;
    const { uid, gid, mode } = statSync(this.path);
    const dir = dirname(this.path);
    const temporary = join(dir, `.${basename(this.path)}-${randomUUID()}`);
    try {
      const file = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(file, JSON.stringify([...next].sort()) + "\n");
        const owner = fstatSync(file);
        if (owner.uid !== uid || owner.gid !== gid) fchownSync(file, uid, gid);
        fchmodSync(file, mode & 0o7777);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, this.path);
      const parent = openSync(dir, "r");
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
