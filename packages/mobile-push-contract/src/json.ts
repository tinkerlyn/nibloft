import type { z } from "zod";
import { utf8 } from "./bytes.js";
import { MAX_PUSH_BODY_BYTES } from "./limits.js";
import { senderProofSchema, signatureSchema, type SenderProof } from "./wire.js";

export type PushBodyFailure = "too_large" | "malformed" | "duplicate_member" | "schema";

const MAX_DEPTH = 8;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const WHITESPACE = /[ \t\n\r]*/y;

class Malformed extends Error {
  readonly reason: "malformed" | "duplicate_member";
  constructor(reason: "malformed" | "duplicate_member") {
    super(reason);
    this.reason = reason;
  }
}

/** RFC 8259 JSON that also rejects a repeated member name at any depth, compared after unescaping. */
function parseStrictJson(source: string): unknown {
  let position = 0;
  const skip = () => {
    WHITESPACE.lastIndex = position;
    WHITESPACE.exec(source);
    position = WHITESPACE.lastIndex;
  };
  const token = (pattern: RegExp) => {
    pattern.lastIndex = position;
    const match = pattern.exec(source);
    if (!match) throw new Malformed("malformed");
    position = pattern.lastIndex;
    return match[0];
  };
  const literal = (word: string) => {
    if (!source.startsWith(word, position)) throw new Malformed("malformed");
    position += word.length;
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new Malformed("malformed");
    skip();
    const next = source[position];
    if (next === "{") {
      position++;
      const entries: [string, unknown][] = [];
      const seen = new Set<string>();
      skip();
      if (source[position] === "}") {
        position++;
        return {};
      }
      for (;;) {
        skip();
        const key = JSON.parse(token(STRING)) as string;
        if (seen.has(key)) throw new Malformed("duplicate_member");
        seen.add(key);
        skip();
        literal(":");
        entries.push([key, value(depth + 1)]);
        skip();
        if (source[position] === ",") {
          position++;
          continue;
        }
        literal("}");
        // fromEntries defines own data properties, so "__proto__" stays an ordinary (and later rejected) member.
        return Object.fromEntries(entries);
      }
    }
    if (next === "[") {
      position++;
      const items: unknown[] = [];
      skip();
      if (source[position] === "]") {
        position++;
        return items;
      }
      for (;;) {
        items.push(value(depth + 1));
        skip();
        if (source[position] === ",") {
          position++;
          continue;
        }
        literal("]");
        return items;
      }
    }
    if (next === '"') return JSON.parse(token(STRING));
    if (next === "t") return (literal("true"), true);
    if (next === "f") return (literal("false"), false);
    if (next === "n") return (literal("null"), null);
    return Number(token(NUMBER));
  };
  const result = value(0);
  skip();
  if (position !== source.length) throw new Malformed("malformed");
  return result;
}

/**
 * The one body parser for the relay and the server: at most 2,048 UTF-8 bytes, no duplicate members, then the
 * strict schema. Run it on the decoded body text before anything else looks at the request.
 */
export function parsePushBody<T extends z.ZodType>(
  schema: T,
  body: string,
): { success: true; data: z.infer<T> } | { success: false; failure: PushBodyFailure } {
  let size: number;
  try {
    size = utf8(body).length;
  } catch {
    return { success: false, failure: "malformed" };
  }
  if (size > MAX_PUSH_BODY_BYTES) return { success: false, failure: "too_large" };
  let value: unknown;
  try {
    value = parseStrictJson(body);
  } catch (error) {
    return { success: false, failure: error instanceof Malformed ? error.reason : "malformed" };
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? { success: true, data: parsed.data } : { success: false, failure: "schema" };
}

export const PUSH_SIGNATURE_HEADER = "nibloft-push-signature";
export const PUSH_INSTANCE_HEADER = "nibloft-push-instance";

type Headers = Readonly<Record<string, string | readonly string[] | undefined>>;

function single(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  // Node joins most repeated custom headers with ", "; the strict field grammar rejects that form too.
  return typeof value === "string" ? value : undefined;
}

/** `Nibloft-Push-Signature` for a request the installation key signs. Repeated or malformed headers give undefined. */
export function readInstallationSignature(headers: Headers): string | undefined {
  const signature = signatureSchema.safeParse(single(headers, PUSH_SIGNATURE_HEADER));
  return signature.success ? signature.data : undefined;
}

/** `Nibloft-Push-Instance` and `Nibloft-Push-Signature` for a request the instance key signs. Header names are lower case, as Node gives them. */
export function readSenderProof(headers: Headers): SenderProof | undefined {
  const proof = senderProofSchema.safeParse({
    instanceHandle: single(headers, PUSH_INSTANCE_HEADER),
    signature: single(headers, PUSH_SIGNATURE_HEADER),
  });
  return proof.success ? proof.data : undefined;
}
