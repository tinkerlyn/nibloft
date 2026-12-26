import fs from "node:fs";
import { Readable } from "node:stream";

/**
 * Sends a file as the body of a `fetch`, and closes it once `send` is done with the answer. Before Node 26, `fetch`
 * leaves the file open when the answer comes before its end: a refusal, or a connection that broke off.
 */
export async function sendFile<T>(file: string, send: (body: ReadableStream) => Promise<T>): Promise<T> {
  const source = fs.createReadStream(file);
  try {
    return await send(Readable.toWeb(source) as ReadableStream);
  } finally {
    source.destroy();
  }
}
