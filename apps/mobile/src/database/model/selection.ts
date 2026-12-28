import { mobileCommandIdSchema } from "../../reuse/contracts";
import { ConnectionError, record } from "../../connection/errors";
import { LOCALES, mobileDatabaseCursorSchema, type MobileDatabaseChange, type MobileDatabasePage, type MobileDatabaseWatermark } from "../../reuse/database";
import type { DatabaseSelection } from "./types";

export function selectionKey({ databaseId, rowId, owner }: DatabaseSelection): string {
  const valid = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 100;
  if (!valid(databaseId) || (rowId !== undefined && !valid(rowId)) || (owner && (rowId || !valid(owner.pageId) || !valid(owner.blockId)))) {
    throw new Error("Invalid database selection.");
  }
  return JSON.stringify([databaseId, rowId ?? null, owner?.pageId ?? null, owner?.blockId ?? null]);
}

export const invalidProjection = () => new ConnectionError("malformed");

export function compareDatabaseWatermark(left: MobileDatabaseWatermark, right: MobileDatabaseWatermark): number {
  if (left.incarnation !== right.incarnation) throw invalidProjection();
  return BigInt(left.seq) < BigInt(right.seq) ? -1 : BigInt(left.seq) > BigInt(right.seq) ? 1 : 0;
}

const kinds = new Set(["schema", "view", "row", "relatedSchema", "relatedRow", "person", "presentation"]);

function readChange(value: unknown): MobileDatabaseChange {
  const change = record(value);
  if (typeof change.key !== "string" || change.key.length > 800) throw invalidProjection();
  if (change.op === "remove") return { op: "remove", key: change.key };
  const frame = record(change.frame);
  if (change.op !== "upsert" || !kinds.has(String(frame.type))) throw invalidProjection();
  switch (frame.type) {
    case "schema":
    case "relatedSchema":
      if (typeof frame.databaseId !== "string" || !Array.isArray(frame.properties)) throw invalidProjection();
      break;
    case "row": {
      const row = record(frame.row);
      if (
        typeof row.id !== "string" ||
        typeof row.title !== "string" ||
        !row.values ||
        !frame.computed ||
        (frame.after !== null && typeof frame.after !== "string")
      )
        throw invalidProjection();
      break;
    }
    case "relatedRow":
      if (typeof frame.databaseId !== "string" || typeof record(frame.raw).id !== "string" || typeof record(frame.label).title !== "string")
        throw invalidProjection();
      break;
    case "person":
      if (typeof frame.id !== "string" || typeof frame.name !== "string") throw invalidProjection();
      break;
    case "presentation":
      if (
        typeof frame.databaseId !== "string" ||
        (frame.version !== null && !(Number.isSafeInteger(frame.version) && Number(frame.version) >= 0)) ||
        (frame.document !== null && !Array.isArray(record(frame.document).layouts))
      )
        throw invalidProjection();
      break;
    case "view":
      if (typeof record(frame.view).id !== "string" || !record(frame.view).config) throw invalidProjection();
      break;
  }
  return change as MobileDatabaseChange & { op: "upsert" };
}

const proof = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 512;

function provesColumnChanges(value: unknown) {
  const { order, properties } = record(value);
  return (order === undefined || proof(order)) && Object.values(record(properties)).every((entry) => proof(record(entry).property) && proof(record(entry).cells));
}

export function readDatabasePage(value: unknown): MobileDatabasePage {
  const page = record(value);
  const watermark = record(page.watermark);
  const cursor = mobileDatabaseCursorSchema.safeParse(page.cursor);
  if (
    !cursor.success ||
    cursor.data.generation !== watermark.incarnation ||
    typeof watermark.seq !== "string" ||
    !/^(0|[1-9]\d{0,30})$/.test(watermark.seq) ||
    !Number.isSafeInteger(page.evaluatorRevision) ||
    !Number.isSafeInteger(page.evaluatedAt) ||
    typeof page.timeZone !== "string" ||
    !LOCALES.includes(page.locale as never) ||
    typeof page.more !== "boolean" ||
    (page.replace !== undefined && page.replace !== true) ||
    !Array.isArray(page.staleDependencies) ||
    page.staleDependencies.length > 32 ||
    page.staleDependencies.some((id) => typeof id !== "string") ||
    (page.settledCommands !== undefined &&
      (page.more || !Array.isArray(page.settledCommands) || page.settledCommands.length > 16 ||
        new Set(page.settledCommands).size !== page.settledCommands.length ||
        page.settledCommands.some((id) => !mobileCommandIdSchema.safeParse(id).success))) ||
    (page.propertyRevisions !== undefined && (page.more || !provesColumnChanges(page.propertyRevisions))) ||
    !Array.isArray(page.changes) ||
    page.changes.length > 500
  ) {
    throw invalidProjection();
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: page.timeZone });
  } catch {
    throw invalidProjection();
  }
  return { ...(page as unknown as MobileDatabasePage), cursor: cursor.data, changes: page.changes.map(readChange) };
}
