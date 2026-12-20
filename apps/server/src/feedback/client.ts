import { createHmac } from "node:crypto";
import { z } from "zod";
import type { FeedbackConfig } from "./config.js";
import { badInput, denied, limited, missing, unavailable } from "./types.js";

const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;

export class FeedbackClient {
  private active = 0;
  private retryAt = 0;

  constructor(private config: FeedbackConfig) {}

  actor(userId: string): string {
    return createHmac("sha256", this.config.identitySecret).update(`native-feedback:${userId}`).digest("hex");
  }

  bridge<T extends z.ZodType>(op: string, input: object, schema: T): Promise<z.infer<T>> {
    return this.request("/api/nibloft-feedback/v1", this.config.bridgeSecret, schema, JSON.stringify({ op, ...input }));
  }

  async ticket(title: string, body: string, receipt: string, actor: string, files: { name: string; data: Buffer }[]) {
    const key = this.config.ticketKey;
    if (!key) throw unavailable();
    const fileSchema = z.object({ data: z.object({ fileId: z.string().regex(/^file_/) }) });
    const attachments = [];
    for (const { name, data } of files) {
      const uploaded = await this.request(`/api/v1/files?name=${encodeURIComponent(name)}`, key, fileSchema,
        new Uint8Array(data), "image/png");
      attachments.push({ fileId: uploaded.data.fileId });
    }
    const result = await this.request("/api/nibloft-feedback/v1", this.config.bridgeSecret, z.object({ id: z.string() }),
      JSON.stringify({ op: "ticket", title, body, receipt, actor, files: attachments.map(({ fileId }) => fileId) }),
      "application/json", { "x-nibloft-feedback-ticket-key": key });
    return result.id;
  }

  private async request<T extends z.ZodType>(path: string, key: string, schema: T, body: BodyInit, contentType = "application/json", headers: Record<string, string> = {}) {
    if (Date.now() < this.retryAt || this.active >= 8) throw unavailable();
    this.active++;
    try {
      const response = await fetch(new URL(path, this.config.upstream), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(7000), body,
        headers: { ...headers, authorization: `Bearer ${key}`, "content-type": contentType, "cache-control": "no-cache, no-store" },
      }).catch(() => null);
      if (!response?.ok) {
        await response?.body?.cancel().catch(() => {});
        if (response?.status === 404 && path === "/api/nibloft-feedback/v1" && response.headers.get("x-nibloft-feedback") === "1") throw missing();
        if (response?.status === 400) throw badInput();
        if (response?.status === 403 && response.headers.get("x-nibloft-feedback") === "1") throw denied();
        if (response?.status === 429) throw limited();
        this.retryAt = Date.now() + 5000;
        throw unavailable();
      }
      if (!response.body) throw unavailable();
      const reader = response.body.getReader();
      let size = 0;
      const chunks = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_UPSTREAM_BYTES) throw unavailable();
          chunks.push(value);
        }
        const data = schema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (data.success) return data.data;
      } catch {
        throw unavailable();
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      throw unavailable();
    } finally {
      this.active--;
    }
  }
}
