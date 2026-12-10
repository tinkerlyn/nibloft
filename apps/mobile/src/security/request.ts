import type { ConnectionClient, RequestOptions } from "../connection/client";
import { ConnectionError } from "../connection/errors";

export type AccountRequest = ReturnType<ConnectionClient["forAccount"]>["request"];

export async function readSecurityJson<T>(request: AccountRequest, path: string, options: RequestOptions): Promise<T> {
  const result = await request<T>(path, options);
  if (result.notModified || result.data === undefined || result.data === null) throw new ConnectionError("malformed");
  return result.data;
}

export function credentialValue(value: unknown): string {
  if (typeof value !== "string" || !value) throw new ConnectionError("malformed");
  return value;
}
