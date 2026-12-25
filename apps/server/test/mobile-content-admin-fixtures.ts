import type { FastifyInstance } from "fastify";
import { vi } from "vitest";

/** Use in a request fixture where only the next file import can wake the extractor. */
export function nextImportCompletion(app: FastifyInstance): Promise<void> {
  const wake = app.extractor.wake.bind(app.extractor);
  return new Promise((resolve) => {
    // The import route wakes the extractor after setting the final status and removing the work directory.
    vi.spyOn(app.extractor, "wake").mockImplementationOnce(() => {
      wake();
      resolve();
    });
  });
}

export function upload(workspaceId: string, text: string | Buffer = "# Imported note\n\nBody", parentId?: string, fieldsLast = false, filename = "note.md", part = "files") {
  const boundary = "nibloft-content-admin-test";
  const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const target = field("workspaceId", workspaceId) + (parentId ? field("parentId", parentId) : "");
  const file = `--${boundary}\r\nContent-Disposition: form-data; name="${part}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  return {
    body: Buffer.concat([
      Buffer.from((fieldsLast ? field("workspaceId", workspaceId) : target) + file),
      Buffer.from(text),
      Buffer.from("\r\n" + (fieldsLast ? field("parentId", parentId ?? "") : "") + `--${boundary}--\r\n`),
    ]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}
