import { createHash } from "node:crypto";
import { MOBILE_DOCUMENT_VECTOR_LIMIT, t } from "@nibloft/shared";
import * as Y from "yjs";
import { CONTENT_FIELD, encodeContent } from "../../collab.js";
import { HttpError } from "../../http.js";

export const MAX_DOCUMENT_STATE = 16 * 1024 * 1024;
const MAX_DOCUMENT_DEPTH = 256;

export const revisionOf = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");
export const tooLarge = () => new HttpError(413, "document_too_large", t("error.documentTooLarge"));
export const invalidUpdate = () => new HttpError(400, "invalid_document_update", t("error.invalidDocumentUpdate"));

export function decodeBase64(value: string, limit: number) {
  if (value.length > Math.ceil((limit * 4) / 3)) throw new HttpError(413, "payload_too_large", t("error.requestTooLarge"));
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return bytes;
}

export function decodeVector(input: string) {
  const vector = decodeBase64(input, MOBILE_DOCUMENT_VECTOR_LIMIT);
  try {
    if (Buffer.from(Y.encodeStateVector(Y.decodeStateVector(vector))).equals(vector)) return vector;
  } catch {
    // The Yjs decoder throws for a truncated vector.
  }
  throw new HttpError(400, "invalid_input", t("error.invalidInput"));
}

/** Parsing an update normally ignores its trailing bytes. Consume the entire wire value. */
export function assertUpdateEncoding(update: Uint8Array) {
  let end: ConstructorParameters<typeof Y.UpdateDecoderV1>[0] | undefined;
  try {
    Y.decodeUpdateV2(
      update,
      class extends Y.UpdateDecoderV1 {
        constructor(decoder: ConstructorParameters<typeof Y.UpdateDecoderV1>[0]) {
          super(decoder);
          end = this.restDecoder;
        }
      },
    );
  } catch {
    throw invalidUpdate();
  }
  if (end?.pos !== update.length) throw invalidUpdate();
}

export function assertIntegratedUpdate(doc: Y.Doc) {
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new HttpError(409, "document_dependencies_missing", t("error.documentDependenciesMissing"));
}

export function projectUpdate(doc: Y.Doc) {
  try {
    const fragment = doc.getXmlFragment(CONTENT_FIELD);
    // A named Y.Map can use the same root name, but it does not represent a Document body.
    for (const item of fragment._map.values()) if (!item.deleted) throw invalidUpdate();
    function inspect(parent: Y.XmlFragment | Y.XmlElement, depth: number) {
      if (depth > MAX_DOCUMENT_DEPTH) throw invalidUpdate();
      for (const child of parent.toArray()) {
        if (child instanceof Y.XmlElement || child instanceof Y.XmlFragment) inspect(child, depth + 1);
        else if (!(child instanceof Y.XmlText) || child.toDelta().some(({ insert }: { insert: unknown }) => typeof insert !== "string")) throw invalidUpdate();
      }
    }
    inspect(fragment, 0);
    const encoded = encodeContent(doc);
    JSON.stringify(encoded.json);
    if (encoded.state.length > MAX_DOCUMENT_STATE) throw tooLarge();
    return encoded;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalidUpdate();
  }
}
