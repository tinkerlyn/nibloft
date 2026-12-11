import { validIssuer } from "../../connection/types";

/** This link comes from the active account and catalog target, never from extension data. */
export function pluginPageBrowserUrl(issuer: unknown, pageId: string): string | undefined {
  if (!validIssuer(issuer) || !/^[a-zA-Z0-9_-]{1,128}$/.test(pageId)) return;
  return issuer + "/page/" + encodeURIComponent(pageId);
}
