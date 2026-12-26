import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { attachments } from "../src/db/schema.js";
import { createExtractor, detectTools, type ExtractTools } from "../src/extract.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let tools: ExtractTools;

beforeAll(async () => {
  tools = await detectTools();
});

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures", name));

async function upload(c: Client, pageId: string, name: string, type: string, data: Buffer) {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await c.request("POST", `/api/pages/${pageId}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  return res.json().attachment.id as string;
}

const search = async (c: Client, q: string) =>
  (await c.get(`/api/search?q=${encodeURIComponent(q)}`)).json().results as {
    id: string;
    title: string;
    snippet: string;
    file?: { id: string; name: string };
  }[];
const status = (id: string) => app.db.select({ s: attachments.textStatus, t: attachments.text }).from(attachments).where(eq(attachments.id, id)).get()!;

describe("search in attached files", { timeout: 60_000 }, () => {
  it("finds the words of text files and files by name, leading to their page", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Maison");
    const notes = await upload(boris, page, "travaux.txt", "text/plain", Buffer.from("Devis du plombier : remplacement du chauffe-eau"));
    const bin = await upload(boris, page, "photo.raw", "application/octet-stream", Buffer.from([0, 1, 2]));
    await app.extractor.drain();
    expect(status(notes)).toEqual({ s: "done", t: "Devis du plombier : remplacement du chauffe-eau" });
    expect(status(bin).s).toBe("unsupported");

    const [hit] = await search(boris, "chauffe eau");
    expect(hit).toMatchObject({ id: page, title: "Maison", file: { id: notes, name: "travaux.txt" } });
    expect(hit!.snippet).toContain("\u0001chauffe\u0002");
    // Accents and case don't matter; the file name is searched too.
    expect((await search(boris, "PLOMBIER"))[0]?.file?.id).toBe(notes);
    expect((await search(boris, "travaux"))[0]?.file?.id).toBe(notes);
  });

  it("reads the waiting files oldest first, past those that need a missing tool, one at a time from the queue", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Maison");
    app.extractor.stop();
    const files = [];
    for (const [i, [name, type]] of (
      [
        ["scan.pdf", "application/pdf"],
        ["a.txt", "text/plain"],
        ["photo.png", "image/png"],
        ["b.txt", "text/plain"],
      ] as const
    ).entries()) {
      const id = await upload(boris, page, name, type, Buffer.from(`Content of ${name}`));
      app.db
        .update(attachments)
        .set({ createdAt: new Date(1_750_000_000_000 - i * 1000) })
        .where(eq(attachments.id, id))
        .run();
      files.push(id);
    }
    // No tool can be found, as on a server without them.
    vi.stubEnv("PATH", path.join(app.config.dataDir, "no-tools"));
    const prepare = vi.spyOn(app.db.$client, "prepare");
    const extractor = createExtractor(app.db, app.config.dataDir, { warn: vi.fn() });
    await extractor.drain();
    extractor.stop();
    const queue = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /^select .* from "attachments" .*"text_status" = \?/.test(sql));
    const read = prepare.mock.calls.filter(([sql]) => sql.startsWith('update "attachments"')).length;
    prepare.mockRestore();
    expect(files.map((id) => status(id))).toEqual([
      { s: "pending", t: null },
      { s: "done", t: "Content of a.txt" },
      { s: "pending", t: null },
      { s: "done", t: "Content of b.txt" },
    ]);
    expect(read).toBe(2);
    // One query for each file, and a last one that finds none left; each takes a single file from the queue's index.
    expect(queue).toHaveLength(5);
    const plan = app.db.$client.prepare(`EXPLAIN QUERY PLAN ${queue[0]}`).all("pending", "[]", 1) as { detail: string }[];
    expect(plan[0]!.detail).toBe("SCAN attachments USING INDEX attachments_pending_text_idx");
    expect(queue[0]).toMatch(/limit \?$/);
  });

  it("only shows files of pages the reader can open, and not in the trash", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Impôts");
    await upload(boris, page, "avis.txt", "text/plain", Buffer.from("Avis d'imposition revenus"));
    await app.extractor.drain();
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    expect(await search(alice, "imposition")).toEqual([]);
    expect(await search(boris, "imposition")).toHaveLength(1);
    await boris.delete(`/api/pages/${page}`);
    expect(await search(boris, "imposition")).toEqual([]);
  });

  it.skipIf(!!process.env.NIBLOFT_SKIP_OCR || (!process.env.CI && !fs.existsSync("/usr/bin/pdftotext")))("reads the text of PDFs", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Logement");
    const id = await upload(boris, page, "quittance.pdf", "application/pdf", fixture("rent.pdf"));
    await app.extractor.drain();
    expect(status(id).s).toBe("done");
    expect((await search(boris, "quittance loyer"))[0]?.file?.id).toBe(id);
  });

  it.skipIf(!!process.env.NIBLOFT_SKIP_OCR || (!process.env.CI && !fs.existsSync("/usr/bin/tesseract")))("reads images and scanned PDFs by OCR", async () => {
    expect(tools.ocr).toContain("fra");
    const page = await boris.createPage(await boris.personalWorkspace(), "Papiers");
    const img = await upload(boris, page, "facture.png", "image/png", fixture("invoice.png"));
    const scan = await upload(boris, page, "contrat.pdf", "application/pdf", fixture("scan.pdf"));
    await app.extractor.drain();
    expect(status(img).t).toContain("Référence client 7731");
    expect(status(scan).t).toContain("assurance habitation");
    expect((await search(boris, "reference 7731"))[0]?.file?.id).toBe(img);
    expect((await search(boris, "echeance annuelle"))[0]?.file?.id).toBe(scan);
  });
});
