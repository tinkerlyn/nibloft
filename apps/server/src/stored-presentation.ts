import type { PresentationDocument } from "@nibloft/shared/presentation";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { databasePresentations } from "./db/schema.js";

const NONE = { version: 0, document: null };

/** The document as it is stored. Only for the server's own use: a reader gets `presentationFor` (presentations.ts). */
export function storedPresentation(db: DbLike, databaseId: string): { version: number; document: PresentationDocument | null } {
  return (
    db
      .select({ version: databasePresentations.version, document: databasePresentations.document })
      .from(databasePresentations)
      .where(eq(databasePresentations.databaseId, databaseId))
      .get() ?? NONE
  );
}
