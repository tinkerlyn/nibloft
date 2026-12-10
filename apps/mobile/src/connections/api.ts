import { createApiTokenInput, mobileCatalogSnapshotSchema, type ApiToken, type CreateApiTokenInput, type MobileCatalogEntry } from "../reuse/security";
import { mobileApiPrefix } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import { credentialValue, readSecurityJson, type AccountRequest } from "../security/request";

export type TokenSpace = Pick<Extract<MobileCatalogEntry, { type: "space" }>, "id" | "name" | "kind" | "order">;

export function connectionsApi(request: AccountRequest) {
  return {
    list: async (signal: AbortSignal) => {
      const { tokens } = await readSecurityJson<{ tokens: ApiToken[] }>(request, "/api/tokens", { signal });
      return tokens.map(({ id, name, prefix, workspaceIds, readOnly, app, expiresAt, lastUsedAt, createdAt }) => ({
        id,
        name,
        prefix,
        workspaceIds,
        readOnly,
        app,
        expiresAt,
        lastUsedAt,
        createdAt,
      }));
    },
    spaces: async (signal: AbortSignal) => {
      const path = `${mobileApiPrefix}/catalog/snapshot`;
      const spaces: TokenSpace[] = [];
      let cursor: string | null = null;
      do {
        const response = await readSecurityJson(request, cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path, { signal });
        const chunk = mobileCatalogSnapshotSchema.safeParse(response);
        if (!chunk.success) throw new ConnectionError("malformed");
        for (const entry of chunk.data.entries) {
          if (entry.type === "space") {
            const { id, name, kind, order } = entry;
            spaces.push({ id, name, kind, order });
          }
        }
        cursor = chunk.data.nextCursor;
      } while (cursor);
      return spaces.sort((a, b) => a.order - b.order);
    },
    create: async (input: CreateApiTokenInput, signal: AbortSignal) => {
      const parsed = createApiTokenInput.safeParse(input);
      if (!parsed.success) throw new ConnectionError("invalid_request");
      const { token } = await readSecurityJson<{ token: string }>(request, "/api/tokens", { method: "POST", body: parsed.data, signal });
      return credentialValue(token);
    },
    revoke: (id: string, signal: AbortSignal) => request(`/api/tokens/${encodeURIComponent(id)}`, { method: "DELETE", signal }),
  };
}

export type ConnectionsApi = ReturnType<typeof connectionsApi>;
