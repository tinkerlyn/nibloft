import Constants from "expo-constants";
import { createContext, useContext } from "react";
import type { PageRole } from "../../reuse/sharing";

/**
 * The native Document editor is on for every server: a pane opens it wherever the server advertises the three Document
 * routes and the person may edit an unlocked Document (`documentEditable`). With `false`, only editor check builds signed
 * in to a loopback server would.
 */
export const DOCUMENT_EDITOR_RELEASED = true;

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

/** `http` or `https`, then exactly `[::1]` or an IPv4 address in 127.0.0.0/8, an optional port, then a path or nothing. */
const LOOPBACK_ORIGIN = /^https?:\/\/(?:\[::1\]|127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?::\d{1,5})?(?:\/|$)/i;

/**
 * An issuer on this device's loopback interface: an `http` or `https` origin whose host is IPv6 `[::1]` or an IPv4
 * address in 127.0.0.0/8, written out in four decimal parts. The authority is matched as written, not through `URL`:
 * React Native's `URL` reads the host of `https://[::1]` as `[` and that of `https://notes.example.com/@127.0.0.1` as
 * `127.0.0.1`. A name such as `localhost` is not taken, since it could be resolved elsewhere; nor is a user name, a
 * shortened or padded address, or an IPv4-mapped IPv6 one.
 */
export function loopbackIssuer(issuer: string | undefined): boolean {
  return typeof issuer === "string" && LOOPBACK_ORIGIN.test(issuer);
}

/**
 * Whether a pane opens the page in the native editor: the server advertises the three Document routes, the catalog
 * grants edit rights on a Document without a lock, and the editor is released, as it is, or this is an editor check
 * build signed in to a loopback server (the README, "The gate").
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
