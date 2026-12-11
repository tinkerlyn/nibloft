import { createHash, createHmac } from "node:crypto";
import type { MobileCatalogEntry } from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { catalogProjectionSecrets, type AuthorProof } from "../library/metadata.js";
import type { CatalogProjectionClock } from "../changes/watermark.js";

// Keep recent applied positions for offline replicas and retries. Retention advances
// only when the reader's projection changes, regardless of shared journal traffic.
const retainedPositions = 64;
const checkpointInterval = 256n;
const scanCacheCapacity = 4_096;

export const readerCatalogSecrets = (secret: string) =>
  catalogProjectionSecrets(secret).map((key) => createHmac("sha256", key).update("nibloft:catalog:reader-position:v1").digest("base64url"));

export function catalogProjectionDigest(metadata: boolean) {
  const digest = createHash("sha256");
  const core = metadata ? createHash("sha256") : undefined;
  let count = 0;
  return {
    add(payload: string, entry?: MobileCatalogEntry) {
      count++;
      digest.update(payload).update("\n");
      if (core) {
        const frame = entry ?? (JSON.parse(payload) as MobileCatalogEntry);
        if (frame.type === "page") {
          const { library: _library, ...original } = frame;
          core.update(JSON.stringify(original)).update("\n");
        } else core.update(payload).update("\n");
      }
    },
    finish() {
      const full = digest.digest("base64url");
      return { digest: full, coreDigest: core?.digest("base64url") ?? full, count };
    },
  };
}

type ProjectionState = ReturnType<ReturnType<typeof catalogProjectionDigest>["finish"]> & { authorProof?: AuthorProof };
interface SavedPosition extends Omit<ProjectionState, "authorProof"> {
  seq: string;
  through: string;
  ordinal: number;
  proof: string | null;
}

type Scope = { userId: string; projection: number; incarnation: string };

type Scan = { ordinal: number; digest: string; through: string; authorProof?: AuthorProof };
const scanCaches = new WeakMap<Db["$client"], Map<string, Scan>>();

export function catalogAccessHead(db: Db) {
  const head = db.$client
    .prepare<{ userId: string; guest: number }, string>(
      `
    SELECT CAST(coalesce(max(seq), 0) AS TEXT) FROM (
      SELECT seq FROM mobile_catalog_access_heads WHERE entity = 'user_grants' AND entity_id = @userId
      UNION ALL SELECT h.seq FROM group_members gm JOIN mobile_catalog_access_heads h ON h.entity_id = gm.group_id
        WHERE gm.user_id = @userId AND h.entity = 'group_grants'
      UNION ALL SELECT seq FROM mobile_catalog_access_heads WHERE entity = 'guest_policy' AND @guest
    )
  `,
    )
    .pluck();
  return (userId: string, guest: boolean) => head.get({ userId, guest: Number(guest) })!;
}

export function catalogReaderPositions(db: Db) {
  const sql = db.$client;
  const recent = scanCaches.get(sql) ?? new Map<string, Scan>();
  scanCaches.set(sql, recent);
  const keyOf = ({ userId, projection, incarnation }: Scope) => JSON.stringify([userId, projection, incarnation]);
  const rows = `SELECT CAST(seq AS TEXT) AS seq, CAST(scanned_seq AS TEXT) AS through, ordinal,
    frame_count AS count, digest, core_digest AS coreDigest, author_proof AS proof
    FROM mobile_catalog_reader_positions WHERE user_id = @userId AND projection = @projection AND incarnation = @incarnation`;
  const latest = sql.prepare<Scope, SavedPosition>(`${rows} ORDER BY ordinal DESC LIMIT 1`);
  const positions = sql.prepare<Scope & { seq: string; metadataRevision: string | null }, SavedPosition>(
    `${rows} AND seq = @seq AND metadata_revision IS @metadataRevision ORDER BY ordinal DESC LIMIT 1`,
  );
  const advance = sql.prepare(`
    UPDATE mobile_catalog_reader_positions SET scanned_seq = @through, author_proof = @proof
    WHERE user_id = @userId AND projection = @projection AND incarnation = @incarnation AND ordinal = @ordinal
  `);
  const insert = sql.prepare(`
    INSERT INTO mobile_catalog_reader_positions
      (user_id, projection, incarnation, ordinal, seq, scanned_seq, frame_count, digest, core_digest, metadata_revision, author_proof)
    VALUES (@userId, @projection, @incarnation, @ordinal, @seq, @through, @count, @digest, @coreDigest, @metadataRevision, @proof)
  `);
  const clearAuthorProof = sql.prepare(`
    UPDATE mobile_catalog_reader_positions SET author_proof = NULL
    WHERE user_id = @userId AND projection = @projection AND incarnation = @incarnation AND ordinal = @ordinal
  `);
  const prune = sql.prepare(`
    DELETE FROM mobile_catalog_reader_positions WHERE user_id = @userId AND projection = @projection
      AND (incarnation <> @incarnation OR ordinal <= @before)
  `);
  function decode(row: SavedPosition) {
    const { proof, ...position } = row;
    const authorProof = proof === null ? undefined : (JSON.parse(proof) as AuthorProof);
    return { ...position, authorProof, persistedThrough: position.through, persistedMetadata: authorProof?.metadataSeq };
  }
  function scan(scope: Scope, position: ReturnType<typeof decode>, through: string, authorProof = position.authorProof) {
    const key = keyOf(scope);
    const next = { ...position, through, authorProof };
    const metadataAdvance = BigInt(authorProof?.metadataSeq ?? "0") - BigInt(position.persistedMetadata ?? "0");
    if (BigInt(through) - BigInt(position.persistedThrough) >= checkpointInterval || metadataAdvance >= checkpointInterval) {
      advance.run({ ...scope, ...position, through, proof: authorProof ? JSON.stringify(authorProof) : null });
      recent.delete(key);
      return { ...next, persistedThrough: through, persistedMetadata: authorProof?.metadataSeq };
    }
    if (through !== position.through || authorProof !== position.authorProof) {
      recent.delete(key);
      if (recent.size >= scanCacheCapacity) recent.delete(recent.keys().next().value!);
      recent.set(key, { ordinal: position.ordinal, digest: position.digest, through, authorProof });
    }
    return next;
  }
  return {
    head(scope: Scope) {
      const row = latest.get(scope);
      if (!row) return;
      const position = decode(row);
      const cached = recent.get(keyOf(scope));
      if (
        cached?.ordinal === position.ordinal &&
        cached.digest === position.digest &&
        BigInt(cached.through) >= BigInt(position.through) &&
        BigInt(cached.authorProof?.metadataSeq ?? "0") >= BigInt(position.authorProof?.metadataSeq ?? "0")
      ) {
        return { ...position, ...cached };
      }
      return position;
    },
    find(scope: Scope, mark: CatalogProjectionClock) {
      const row = positions.get({ ...scope, seq: mark.seq, metadataRevision: mark.metadataRevision ?? null });
      return row && decode(row);
    },
    scan(scope: Scope, position: ReturnType<typeof decode>, through: string, metadataSeq?: string) {
      const proof = position.authorProof;
      if (position.through === through && proof?.metadataSeq === metadataSeq) return;
      scan(scope, position, through, proof && { ...proof, metadataSeq: metadataSeq ?? proof.metadataSeq });
    },
    record(scope: Scope, current: ReturnType<typeof decode> | undefined, state: ProjectionState, through: string) {
      if (current?.digest === state.digest) {
        const authorProof =
          state.authorProof && current.authorProof ? { ...state.authorProof, metadataRevision: current.authorProof.metadataRevision } : state.authorProof;
        return { ...scan(scope, current, through, authorProof), changed: false };
      }
      const proof = state.authorProof ? JSON.stringify(state.authorProof) : null;
      const ordinal = (current?.ordinal ?? 0) + 1;
      const seq = current && current.coreDigest === state.coreDigest ? current.seq : (BigInt(current?.seq ?? "0") + 1n).toString();
      if (current?.authorProof) clearAuthorProof.run({ ...scope, ordinal: current.ordinal });
      insert.run({ ...scope, ...state, ordinal, seq, through, metadataRevision: state.authorProof?.metadataRevision ?? null, proof });
      recent.delete(keyOf(scope));
      prune.run({ ...scope, before: ordinal - retainedPositions });
      return {
        ...state,
        authorProof: state.authorProof,
        seq,
        ordinal,
        through,
        persistedThrough: through,
        persistedMetadata: state.authorProof?.metadataSeq,
        changed: true,
      };
    },
  };
}
