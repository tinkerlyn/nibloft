import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileImportJob } from "@nibloft/shared";
import { expect, vi } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { captureScopedBackup, verifyScopedBackup, type ScopedBackupScope } from "../../server/src/scoped-backup";
import { writeWorkspaceArchive } from "../../server/src/scoped-backup-interchange";
import { Client, makeApp } from "../../server/test/helpers";
import { pollImportFiles, uploadImportFiles } from "../src/lib/file-import";

type App = Awaited<ReturnType<typeof makeApp>>;
type InjectedResponse = Awaited<ReturnType<Client["request"]>>;

export async function send(client: Client, path: string, init?: RequestInit) {
  const url = new URL(path, "http://localhost:3000");
  if (url.origin !== "http://localhost:3000") throw new Error(`Unexpected fixture request to ${url.origin}`);
  const request = new Request(url, init);
  return client.request(
    request.method,
    url.pathname + url.search,
    request.body ? Buffer.from(await request.arrayBuffer()) : undefined,
    Object.fromEntries(request.headers),
  );
}

export function checked<T>(response: InjectedResponse, status = 200): T {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

/** Route browser API reads and the multipart picker upload through Fastify injection. */
export function connectBrowser(client: Client) {
  class InjectedXHR {
    status = 0;
    response: unknown;
    responseType = "";
    withCredentials = false;
    upload = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    onloadend?: () => void;
    private controller = new AbortController();
    private method = "";
    private path = "";
    private headers: InjectedResponse["headers"] = {};

    open(method: string, path: string) {
      this.method = method;
      this.path = path;
    }
    getResponseHeader(name: string) {
      return (this.headers[name] as string | undefined) ?? null;
    }
    abort() {
      this.controller.abort();
      this.onabort?.();
      this.onloadend?.();
    }
    send(body: FormData) {
      expect(this.withCredentials).toBe(true);
      void send(client, this.path, { method: this.method, body, signal: this.controller.signal })
        .then((response) => {
          if (this.controller.signal.aborted) return;
          this.status = response.statusCode;
          this.headers = response.headers;
          this.response = response.json();
          this.onload?.();
        })
        .catch(() => {
          if (!this.controller.signal.aborted) this.onerror?.();
        })
        .finally(() => {
          if (!this.controller.signal.aborted) this.onloadend?.();
        });
    }
  }

  vi.stubGlobal("XMLHttpRequest", InjectedXHR);
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const response = await send(client, path, init);
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(name, String(value));
    return new Response([204, 304].includes(response.statusCode) ? null : new Uint8Array(response.rawPayload), { status: response.statusCode, headers });
  });
}

export async function importTo(workspaceId: string, file: File) {
  const { job } = await uploadImportFiles({ workspaceId }, [file], () => {});
  let finished: FileImportJob | null = null;
  await expect
    .poll(async () => {
      finished = (await pollImportFiles(workspaceId)).job;
      return finished?.id === job.id ? finished.status : undefined;
    })
    .toMatch(/^(done|failed)$/);
  const result = finished!;
  expect(result.status, result.error ?? undefined).toBe("done");
  return result;
}

/** The ZIPs of each of these spaces by format. They have to be all that the backup holds, in this order. */
export async function captureFiles(app: App, scope: ScopedBackupScope, workspaceIds: string[]) {
  const scratch = await mkdtemp(join(tmpdir(), "nibloft-scoped-client-"));
  try {
    const capture = await captureScopedBackup(
      { db: app.db, dataDir: app.config.dataDir, flushPendingStores: () => app.collab.flushPendingStores() },
      scope,
      scratch,
      { scope, assertAuthorized() {} },
    );
    try {
      capture.assertPublishable();
      await verifyScopedBackup(capture.directory, scope, capture.verification);
      const manifest: { workspaces: { id: string; archives: { name: string; format: string }[] }[] } = JSON.parse(
        await readFile(join(capture.directory, "manifest.json"), "utf8"),
      );
      expect(manifest.workspaces.map(({ id }) => id)).toEqual(workspaceIds);
      const spaces: Map<string, File>[] = [];
      for (const { archives } of manifest.workspaces) {
        const files = new Map<string, File>();
        for (const { name, format } of archives) {
          expect(files.has(format)).toBe(false);
          files.set(format, new File([new Uint8Array(await readFile(join(capture.directory, name)))], name, { type: "application/zip" }));
        }
        spaces.push(files);
      }
      return spaces;
    } finally {
      await capture.dispose();
    }
  } finally {
    await removeTestTempDir(scratch);
  }
}

export async function legacySplitFiles(pdf: Uint8Array) {
  const scratch = await mkdtemp(join(tmpdir(), "nibloft-legacy-scoped-client-"));
  const entry = {
    page: "Legacy notes/Legacy PDF.md",
    title: "Legacy PDF",
    filename: "legacy.pdf",
    path: "nibloft-files/legacy.pdf",
    sha256: createHash("sha256").update(pdf).digest("hex"),
    size: pdf.length,
  };
  const makeZip = async (format: "file" | "markdown", entries: [string, Buffer][]) => {
    const name = `legacy-${format}.zip`;
    const path = join(scratch, name);
    await writeWorkspaceArchive({ format, entries: new Map(entries), files: [], pages: 1 }, new Map(), path);
    return new File([new Uint8Array(await readFile(path))], name, { type: "application/zip" });
  };
  try {
    const markdown = await makeZip("markdown", [["Legacy notes.md", Buffer.from("---\ntitle: Legacy notes\n---\n\nOriginal legacy notes\n")]]);
    const file = await makeZip("file", [
      ["nibloft-export.json", Buffer.from(JSON.stringify({ version: 1, files: [entry] }))],
      [entry.page, Buffer.from("---\ntitle: Legacy PDF\npageType: file\n---\n")],
      [entry.path, Buffer.from(pdf)],
    ]);
    return { markdown, file };
  } finally {
    await removeTestTempDir(scratch);
  }
}
