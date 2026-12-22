import Constants from "expo-constants";
import { createContext, useContext } from "react";
import type { PageRole } from "../../reuse/sharing";

/**
 * Turns the native Document editor on for every server. It stays `false` until the acceptance harness passes and the
 * owner approves the release; until then only editor check builds signed in to a loopback server edit a Document.
 */
export const DOCUMENT_EDITOR_RELEASED = false;

/** What the gate reads for one page: the server's advertised Document routes, the page's catalog frame and the issuer. */
export type EditorGateInput = {
  documents?: { snapshot?: boolean; changes?: boolean; updates?: boolean };
  page?: { kind: "page" | "database" | "row"; pageType: string | null; role: PageRole; locked?: boolean };
  issuer?: string;
};

export type EditorGateSwitches = { released: boolean; editorCheck: boolean };

/**
 * Debug builds, and Release builds made with NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK=true for the simulator check. The
 * variable is off by default, and app.config.ts refuses it for the App Store bundle identifier.
 */
export const documentEditorCheckBuild = () => __DEV__ || Constants.expoConfig?.extra?.documentEditorCheck === true;

/**
 * An issuer on this device's loopback interface: an `https` origin whose host is an IPv4 address in 127.0.0.0/8 or
 * IPv6 `::1`. A name such as `localhost` is not taken, since it could be resolved elsewhere.
 */
export function loopbackIssuer(issuer: string | undefined): boolean {
  if (!issuer) return false;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.hostname === "[::1]") return true;
  const parts = url.hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * Whether a pane opens the page in the native editor: the server advertises the three Document routes, the catalog
 * grants edit rights on a Document without a lock, and the editor is released or this is an editor check build signed
 * in to a loopback server (the README, "The gate").
 */
export function documentEditable(input: EditorGateInput, switches: EditorGateSwitches): boolean {
  const { documents, page } = input;
  if (documents?.snapshot !== true || documents.changes !== true || documents.updates !== true) return false;
  if (!page || page.kind === "database" || (page.pageType ?? "document") !== "document") return false;
  if ((page.role !== "full" && page.role !== "editor") || page.locked === true) return false;
  return switches.released || (switches.editorCheck && loopbackIssuer(input.issuer));
}

export type EditorGate = (input: EditorGateInput) => boolean;

/** The gate of this build. */
export const editorGate: EditorGate = (input) =>
  documentEditable(input, {
    released: DOCUMENT_EDITOR_RELEASED,
    // Read only when the rest of the rule allows editing.
    get editorCheck() {
      return documentEditorCheckBuild();
    },
  });

/** Tests put another gate here; the app uses this build's. */
export const EditorGateContext = createContext<EditorGate>(editorGate);

export const useEditorGate = () => useContext(EditorGateContext);
