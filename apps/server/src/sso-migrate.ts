import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { z } from "zod";
import { entraIssuer, entraTenant, guid, isEntra } from "./sso.js";

const value = (max: number) => z.string().min(1).max(max).refine((text) => !!text.trim() && !/[\p{Cc}]/u.test(text));
const mappingInput = z.array(z.object({
  userId: value(255),
  legacySubject: value(255),
  issuer: value(301),
  subject: value(255),
}).strict()).min(1).max(10_000);

function validIdentity(issuer: string, subject: string) {
  const url = URL.parse(issuer);
  if (!url || !["https:", "http:"].includes(url.protocol) || /[\s?#\\]/.test(issuer) ||
    url.username || url.password) return false;
  if (!isEntra(issuer)) return true;
  const tenant = entraTenant(issuer);
  return !!tenant && issuer === entraIssuer(tenant) && guid.test(subject) && subject === subject.toLowerCase();
}

/** Review or apply explicit mappings to a stopped server's already-migrated SQLite database. */
export function migrateLegacySso(databaseFile: string, manifest: unknown, applyDigest?: string) {
  const parsed = mappingInput.safeParse(manifest);
  if (!parsed.success) throw new Error("Expected an array of mappings with userId, legacySubject, issuer and subject.");
  const mappings = parsed.data;
  const userIds = new Set<string>();
  const identities = new Set<string>();
  for (const [index, { userId, issuer, subject }] of mappings.entries()) {
    const identity = JSON.stringify([issuer, subject]);
    if (!validIdentity(issuer, subject)) throw new Error(`Mapping ${index + 1} has an invalid issuer or subject.`);
    if (userIds.has(userId) || identities.has(identity)) throw new Error(`Mapping ${index + 1} repeats a user or provider identity.`);
    userIds.add(userId);
    identities.add(identity);
  }
  const filename = realpathSync(databaseFile);
  const { ino, mtimeNs, size } = statSync(filename, { bigint: true });
  const digest = createHash("sha256").update(JSON.stringify([filename, String(ino), String(mtimeNs), String(size), mappings])).digest("hex");
  if (applyDigest !== undefined && applyDigest !== digest) throw new Error("The dry-run digest changed. Review the mappings and dry-run this database again.");

  const sqlite = new Database(filename, { fileMustExist: true, readonly: applyDigest === undefined, timeout: 0 });
  try {
    sqlite.pragma("foreign_keys = ON");
    const account = sqlite.prepare<[string], { sso_subject: string | null; disabled: number }>("SELECT sso_subject, disabled FROM users WHERE id = ?");
    const byUser = sqlite.prepare("SELECT 1 FROM sso_identities WHERE user_id = ?");
    const byIdentity = sqlite.prepare("SELECT 1 FROM sso_identities WHERE issuer = ? AND subject = ?");
    const migrate = sqlite.transaction(() => {
      for (const [index, { userId, legacySubject, issuer, subject }] of mappings.entries()) {
        const row = account.get(userId);
        if (!row || row.disabled || row.sso_subject !== legacySubject) {
          throw new Error(`Mapping ${index + 1} needs an enabled account with that legacy subject.`);
        }
        if (byUser.get(userId) || byIdentity.get(issuer, subject)) {
          throw new Error(`Mapping ${index + 1} conflicts with a confirmed binding.`);
        }
      }
      if (applyDigest === undefined) return;
      const insert = sqlite.prepare("INSERT INTO sso_identities (user_id, issuer, subject) VALUES (?, ?, ?)");
      for (const { userId, issuer, subject } of mappings) insert.run(userId, issuer, subject);
    });
    if (applyDigest === undefined) migrate.deferred();
    else migrate.immediate();
    return { count: mappings.length, digest, applied: applyDigest !== undefined };
  } finally {
    sqlite.close();
  }
}

function main(args: string[]) {
  const [databaseFile, mappingFile, flag, digest] = args;
  if (!databaseFile || !mappingFile || (args.length !== 2 && (args.length !== 4 || flag !== "--apply" || !/^[a-f\d]{64}$/.test(digest ?? "")))) {
    throw new Error("Usage: node dist/sso-migrate.js <database file> <mapping.json> [--apply <dry-run digest>]");
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(mappingFile, "utf8"));
  } catch {
    throw new Error("Could not read the mapping file as JSON.");
  }
  const result = migrateLegacySso(databaseFile, manifest, digest);
  if (result.applied) console.log(`Added ${result.count} confirmed SSO binding(s).`);
  else console.log(`Dry run validated ${result.count} mapping(s). Re-run with --apply ${result.digest} after review.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "SSO migration failed.");
    process.exitCode = 1;
  }
}
