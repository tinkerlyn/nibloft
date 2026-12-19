import { MOBILE_DOCUMENT_VECTOR_LIMIT, mobileAssetManifestResponse, mobileDocumentChangesSchema, mobileDocumentSnapshotSchema } from "../reuse/contracts";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { base64url } from "../sync/catalog";
import { DOCUMENT_FIELD } from "../reuse/document";
import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../connection/client";
import type { Task, WriteTransaction } from "../storage";
import { ConnectionError } from "../connection/errors";
import { documentAttachmentId } from "./attachment";
import type { BodyKind, DownloadAsset, Reason } from "./model";

export class DownloadFailure extends Error {
  constructor(
    readonly reason: Reason,
    readonly permanent = false,
    readonly estimatedBytes?: number,
    /** Revoke a refused feature grant only in the fenced failure transaction. */
    readonly invalidate?: (tx: WriteTransaction) => Task<void>,
  ) {
    super(reason);
  }
}

export type Body = {
  version: string;
  bytes: Uint8Array;
  dependencies: string[];
  requiredAssets: string[];
  /** Additional persistent bytes outside the body BLOB. No writes during fetch. */
  stage?: { bytes: number; publish(tx: WriteTransaction): Task<void> };
};
export type BodyRequest = {
  pageId: string;
  generation: string;
  previous?: Uint8Array;
  previousVersion?: string;
  previousRequiredAssets?: readonly string[];
  /** Mounted and detached readers can still journal gestures against their original. */
  canPublishFile?: (id: string, hash: string, replacing: boolean) => boolean;
  canReplaceSurface?: () => boolean;
  signal: AbortSignal;
  /** Check selection before each request, including internal retries. */
  beforeSend?: (() => void | Promise<void>) & { checkAtDispatch?: () => void };
};

/** Preserve a feature's async dispatch wrapper and both last-turn checks. */
export function bodyBeforeSend(input: BodyRequest): BodyRequest["beforeSend"];
export function bodyBeforeSend(input: BodyRequest, feature: RequestOptions["beforeSend"]): RequestOptions["beforeSend"];
export function bodyBeforeSend({ beforeSend }: BodyRequest, feature?: RequestOptions["beforeSend"]): RequestOptions["beforeSend"] {
  if (!feature) return beforeSend;
  if (!beforeSend) return feature;
  return Object.assign(
    async () => {
      await beforeSend();
      return feature();
    },
    {
      checkAtDispatch: () => {
        feature.checkAtDispatch?.();
        beforeSend.checkAtDispatch?.();
      },
    },
  );
}

type RowPropertiesStage = NonNullable<Body["stage"]> & {
  previousBytes: number;
  changed: boolean;
  filesChanged: boolean;
};

export interface BodyDownloader {
  kind: BodyKind;
  /** Reserved for the built-in File fallback, which can only obtain the original. */
  originalOnly?: true;
  fetch(request: BodyRequest): Promise<Body>;
  /** A page pin can acquire the row selector independently of its body type. */
  rowProperties?: (input: BodyRequest, databaseId: string, pageType: BodyKind) => Promise<RowPropertiesStage>;
  verify(body: Body): boolean;
  bytes(body: Body): number;
}
export type AssetIdentity = Pick<DownloadAsset, "id" | "hash" | "size" | "reason">;
export type DownloadWire = {
  bodies: ReadonlyMap<BodyKind, BodyDownloader>;
  manifest(request: BodyRequest): Promise<AssetIdentity[]>;
  changes(
    generation: string,
    documents: { id: string; sequence: string }[],
    signal: AbortSignal,
    beforeSend?: BodyRequest["beforeSend"],
  ): Promise<{
    changed: { id: string; sequence: string }[];
    unavailable: string[];
  }>;
  chunk(request: BodyRequest, asset: AssetIdentity, offset: number, length: number): Promise<{ bytes: Uint8Array; restart: boolean }>;
};
// The current mobile asset manifest exposes identity but omits ownership.
// An owning feature can supply the authorized source mapping when available.
export type QuoteSource = (attachmentId: string, request: BodyRequest) => Promise<string | null>;

function decode(value: string) {
  const decoded = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(decoded, (value) => value.charCodeAt(0));
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function references(document: Doc, issuer: string) {
  const nodes = [...document.getXmlFragment(DOCUMENT_FIELD).toArray()];
  const refs = new Set<string>();
  const quotes = new Set<string>();
  const values: unknown[] = [];
  while (nodes.length) {
    const node = nodes.pop();
    if (node instanceof XmlElement) {
      const attrs = node.getAttributes();
      if (node.nodeName === "fileQuote") {
        const id = attrs.attachmentId;
        if (typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id)) {
          refs.add(id);
          quotes.add(id);
        }
      }
      nodes.push(...node.toArray());
      values.push(attrs);
    } else if (node instanceof XmlText) {
      for (const delta of node.toDelta() as { attributes?: Record<string, unknown> }[]) values.push(delta.attributes?.link);
    }
  }
  while (values.length) {
    const value = values.pop();
    const id = documentAttachmentId(value, issuer);
    if (id) refs.add(id);
    else if (value && typeof value === "object") values.push(...Object.values(value));
  }
  return { refs, quotes };
}

/** The account's record of requests to the Document snapshot, updates and changes routes, which share one limit. */
export type DocumentRequests = { take(): void };

/** Records each request in `requests` as it leaves, after its last check, retries included. */
function recorded(beforeSend: BodyRequest["beforeSend"], requests?: DocumentRequests): BodyRequest["beforeSend"] {
  if (!requests) return beforeSend;
  return Object.assign(async () => beforeSend?.(), {
    checkAtDispatch: () => {
      beforeSend?.checkAtDispatch?.();
      requests.take();
    },
  });
}

export function downloadWire(
  connection: Pick<ConnectionClient, "pinAccount">,
  identity: Parameters<ConnectionClient["pinAccount"]>[0],
  extensions: readonly BodyDownloader[] = [],
  quoteSource?: QuoteSource,
  digest?: (bytes: Uint8Array) => Promise<string>,
  /** Snapshot and change requests are recorded here; downloads wait only for the server's own 429. */
  requests?: DocumentRequests,
): DownloadWire {
  const document: BodyDownloader = {
    kind: "document",
    async fetch(input) {
      const { pageId, generation, previous, signal, beforeSend } = input;
      const account = await connection.pinAccount(identity);
      async function read(base?: Uint8Array): Promise<Body> {
        const doc = new Doc();
        try {
          if (base) applyUpdate(doc, base);
          const query = new URLSearchParams({ id: pageId, incarnation: generation });
          if (base) {
            const vector = encodeStateVector(doc);
            if (vector.length > MOBILE_DOCUMENT_VECTOR_LIMIT) return read();
            query.set("stateVector", base64url(vector));
          }
          await beforeSend?.();
          const response = await account.request(`${mobileApiPrefix}/documents/snapshot?${query}`, { signal, beforeSend: recorded(beforeSend, requests) });
          const snapshot = mobileDocumentSnapshotSchema.parse(response.notModified ? null : response.data);
          if (snapshot.id !== pageId || snapshot.incarnation !== generation) throw new DownloadFailure("integrity");
          applyUpdate(doc, decode(snapshot.update));
          const bytes = encodeStateAsUpdate(doc);
          if (!sameBytes(encodeStateVector(doc), decode(snapshot.stateVector)) || (digest && (await digest(bytes)) !== snapshot.revision)) {
            if (base) return read();
            throw new DownloadFailure("integrity");
          }
          const { quotes, refs } = references(doc, identity.issuer);
          const dependencies = new Set<string>();
          for (const id of quotes) {
            if (quoteSource) await beforeSend?.();
            const source = await quoteSource?.(id, input);
            // A quote with no authorized owner ID cannot certify its source page.
            dependencies.add(source ?? `#attachment:${id}`);
          }
          dependencies.delete(pageId);
          return { version: snapshot.sequence, bytes, dependencies: [...dependencies], requiredAssets: [...refs] };
        } finally {
          doc.destroy();
        }
      }
      return read(previous);
    },
    verify: (body) => body.bytes.length >= 2,
    bytes: (body) => body.bytes.length,
  };
  const file: BodyDownloader = {
    kind: "file",
    originalOnly: true,
    // The bytes of a File page's body come from its mandatory manifest entry.
    fetch: async () => ({ version: "file", bytes: new Uint8Array(), dependencies: [], requiredAssets: [] }),
    verify: () => true,
    bytes: () => 0,
  };
  const bodies = new Map([document, file, ...extensions].map((body) => [body.kind, body]));
  return {
    bodies,
    async manifest({ pageId, generation, signal, beforeSend }) {
      const account = await connection.pinAccount(identity);
      const assets: AssetIdentity[] = [];
      let after: string | null = null;
      do {
        const query = new URLSearchParams({ pageId, incarnation: generation });
        if (after) query.set("after", after);
        await beforeSend?.();
        const response = await account.request(`${mobileApiPrefix}/assets/manifest?${query}`, { signal, beforeSend });
        const manifest = mobileAssetManifestResponse.parse(response.notModified ? null : response.data);
        const page = manifest.pages[0];
        if (manifest.incarnation !== generation || manifest.pages.length !== 1 || page?.pageId !== pageId) throw new DownloadFailure("integrity");
        if ("error" in page)
          throw new ConnectionError("api_error", { status: page.status, serverCode: page.error, retryAfterMs: page.retryAfter && page.retryAfter * 1000 });
        const previous: string | null = after;
        for (const entry of page.assets) {
          if (after && entry.id <= after) throw new DownloadFailure("integrity");
          after = entry.id;
          assets.push({ id: entry.id, size: entry.size, hash: "sha256" in entry ? entry.sha256 : null, reason: "reason" in entry ? entry.reason : null });
        }
        if (page.nextAfter !== null && (after === previous || page.nextAfter !== after)) throw new DownloadFailure("integrity");
        after = page.nextAfter;
      } while (after !== null);
      return assets;
    },
    async changes(incarnation, documents, signal, beforeSend) {
      const account = await connection.pinAccount(identity);
      await beforeSend?.();
      const response = await account.request(`${mobileApiPrefix}/documents/changes`, {
        method: "POST",
        body: { incarnation, documents },
        signal,
        beforeSend: recorded(beforeSend, requests),
      });
      const changes = mobileDocumentChangesSchema.parse(response.notModified ? null : response.data);
      const ids = new Set(documents.map(({ id }) => id));
      if (changes.incarnation !== incarnation || ![...changes.changed.map(({ id }) => id), ...changes.unavailable].every((id) => ids.delete(id))) {
        throw new DownloadFailure("integrity");
      }
      return changes;
    },
    async chunk({ generation, signal, beforeSend }, asset, offset, length) {
      const account = await connection.pinAccount(identity);
      const end = offset + length - 1;
      await beforeSend?.();
      const result = await account.readAssetChunk(asset.id, generation, offset, end, asset.hash!, signal, beforeSend);
      if (result.notModified || !result.data) throw new DownloadFailure("integrity");
      const bytes = decode(result.data.base64);
      if (result.status === 200 && bytes.length === asset.size) return { bytes, restart: offset > 0 || bytes.length !== length };
      if (result.status !== 206 || result.data.contentRange !== `bytes ${offset}-${end}/${asset.size}` || bytes.length !== length) {
        throw new DownloadFailure("integrity");
      }
      return { bytes, restart: false };
    },
  };
}
