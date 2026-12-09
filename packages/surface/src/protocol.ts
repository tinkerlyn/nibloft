// ---- Basics ----

/** Canonical lowercase UUID, versions 1–8, RFC 9562 variant. */
export type SurfaceId = string;
/** Fractional order key: 1–64 characters of 0-9A-Za-z, compared by character code; ties by id. */
export type OrderKey = string;
/** "#rrggbb", "#rrggbbaa" (lowercase) or a palette token such as "default". */
export type SurfaceColor = string;
export type Point = [x: number, y: number];
export type Rect = [x: number, y: number, width: number, height: number];
/** Tuple on the surface wire. The ink codec's Bounds type is a named-field object. */
export type SurfaceBounds = [minX: number, minY: number, maxX: number, maxY: number];
/** x' = a·x + c·y + tx, y' = b·x + d·y + ty. */
export type Affine = [a: number, b: number, c: number, d: number, tx: number, ty: number];

export type SurfacePageType = "notebook" | "whiteboard";
export const KNOWN_ITEM_TYPES = ["stroke", "text", "sticky", "shape"] as const;
export type KnownItemType = (typeof KNOWN_ITEM_TYPES)[number];
/** Item types are open: a client keeps types it doesn't know. */
export type ItemType = KnownItemType | (string & {});

export interface SurfaceEpoch {
  incarnation: string;
  generation: number;
}

// ---- Payloads (unknown fields are kept: every payload is open) ----

export interface StrokePayload {
  /** Standard base64 of the packed stroke (INK_FORMAT.md), at most 384,000 bytes decoded. */
  data: string;
  transform?: Affine;
  [field: string]: unknown;
}

export interface TextPayload {
  x: number;
  y: number;
  text: string;
  size: number;
  color: SurfaceColor;
  width?: number;
  align?: "left" | "center" | "right";
  [field: string]: unknown;
}

export interface StickyPayload {
  rect: Rect;
  text: string;
  color: SurfaceColor;
  size?: number;
  [field: string]: unknown;
}

type ShapeStroke = { color: SurfaceColor; width: number; [field: string]: unknown };
type ShapeExtras = { stroke: ShapeStroke; [field: string]: unknown };
export type ShapePayload = ShapeExtras &
  (
    | { shape: "line"; from: Point; to: Point; rect?: never; fill?: never; heads?: never }
    | { shape: "arrow"; from: Point; to: Point; heads?: "end" | "both"; rect?: never; fill?: never }
    | { shape: "rect" | "ellipse"; rect: Rect; fill?: SurfaceColor; from?: never; to?: never; heads?: never }
  );

export type SurfacePayload = StrokePayload | TextPayload | StickyPayload | ShapePayload | Record<string, unknown>;

// ---- Items and scopes ----

export interface SurfaceItem<P = SurfacePayload> {
  id: SurfaceId;
  scopeId: SurfaceId;
  type: ItemType;
  order: OrderKey;
  rev: number;
  payload: P;
  bounds: SurfaceBounds;
  /** Authenticated reads only. */
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SurfaceTombstone {
  id: SurfaceId;
  rev: number;
}

export interface Paper {
  kind: "blank" | "ruled" | "grid" | "dotted" | (string & {});
  spacing?: number;
  color?: SurfaceColor;
  margin?: number;
  [field: string]: unknown;
}

export type ScopeKind = "sheet" | "board" | (string & {});

export interface SurfaceScope {
  id: SurfaceId;
  kind: ScopeKind;
  order: OrderKey;
  height: number | null;
  paper: Paper | null;
  rev: number;
  seq: number;
  itemSeq: number;
  itemCount: number;
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface SurfaceLimits {
  strokeBytes: number; // 384000
  payloadJsonBytes: number; // 32768
  textChars: number; // 10000 Unicode scalars
  paperJsonBytes: number; // 2048
  sheetItems: number; // 10000
  sheetBytes: number; // 8 MiB
  notebookSheets: number; // 500
  retainedSheets: number; // 1000
  pageBytes: number; // 256 MiB
  boardItems: number; // 20000
  boardBytes: number; // 32 MiB
  issuedItemIds: number; // 1000000
  issuedScopeIds: number; // 2000
  receiptsPerPage: number; // 1000000
  opsPerRequest: number; // 200
  mutationsPerOperation: number; // 2000
  mutationsPerRequest: number; // 5000
  requestBytes: number; // 5 MiB
  itemsPerPage: number; // 2000
  readPageBytes: number; // 4 MiB
  retentionDays: number; // 90
}

export const SURFACE_LIMITS: SurfaceLimits = {
  strokeBytes: 384_000,
  payloadJsonBytes: 32_768,
  textChars: 10_000,
  paperJsonBytes: 2 * 1024,
  sheetItems: 10_000,
  sheetBytes: 8 * 1024 * 1024,
  notebookSheets: 500,
  retainedSheets: 1_000,
  pageBytes: 256 * 1024 * 1024,
  boardItems: 20_000,
  boardBytes: 32 * 1024 * 1024,
  issuedItemIds: 1_000_000,
  issuedScopeIds: 2_000,
  receiptsPerPage: 1_000_000,
  opsPerRequest: 200,
  mutationsPerOperation: 2_000,
  mutationsPerRequest: 5_000,
  requestBytes: 5 * 1024 * 1024,
  itemsPerPage: 2_000,
  readPageBytes: 4 * 1024 * 1024,
  retentionDays: 90,
};

export type SurfaceActions = { edit: true } | { edit: false; reason: "role" | "locked" | "read_only_token" };

// ---- Reads ----

interface SurfaceManifestFields {
  pageId: string;
  pageType: SurfacePageType;
  schemaVersion: 1;
  epoch: SurfaceEpoch;
  /** Page head: change detection and baseSeq only, never a cursor. */
  seq: number;
  lowWater: number;
  scopes: SurfaceScope[];
  itemTypes: ItemType[];
}

export type SurfaceManifest = SurfaceManifestFields & {
  limits: SurfaceLimits;
  actions: SurfaceActions;
};
export type PublicSurfaceManifest = SurfaceManifestFields & {
  scopes: Omit<SurfaceScope, "createdBy">[];
};

export type SurfaceItemsQuery =
  | { next: string; since?: never; epoch?: never; limit?: never }
  | { since: string; epoch: string; limit?: string; next?: never }
  | { limit?: string; since?: never; epoch?: never; next?: never };

type SurfaceItemsPageFields = {
  scopeId: SurfaceId;
  epoch: SurfaceEpoch;
  mode: "full" | "delta";
  items: SurfaceItem[];
  deleted: SurfaceTombstone[];
};
export type SurfaceItemsPage = SurfaceItemsPageFields & ({ next: string; cursor: null } | { next: null; cursor: number });
export type PublicSurfaceItemsPage = Omit<SurfaceItemsPage, "items" | "next" | "cursor"> & {
  items: Omit<SurfaceItem, "createdBy">[];
} & ({ next: string; cursor: null } | { next: null; cursor: number });

export type ResyncReason = "cursor_expired" | "cursor_ahead" | "epoch_changed" | "continuation_expired";

export interface ResyncRequired {
  error: "resync_required";
  reason: ResyncReason;
  message: string;
  epoch: SurfaceEpoch;
  lowWater: number;
  seq: number;
}

export interface SurfaceBodyDescriptor {
  pageType: SurfacePageType;
  schemaVersion: number;
  epoch: SurfaceEpoch;
  seq: number;
  surface: {
    manifest: string;
    items: string; // contains "{scopeId}"
    ops: string;
    scopeCount: number;
    itemCount: number;
    boardScopeId: SurfaceId | null;
  };
  actions: { read: true } & SurfaceActions;
}

export interface SurfaceCapabilities {
  schemaVersion: 1;
  incarnation: string;
}

export type OfflineSurfaceIdentity =
  { id: SurfaceId; pageType: "notebook"; initialSheetId: SurfaceId } | { id: SurfaceId; pageType: "whiteboard"; initialSheetId?: never };

export interface OfflineSurfaceCreateHeaders {
  "Idempotency-Key": SurfaceId;
  "X-Nibloft-Sync-Incarnation": string;
}

export type OfflineSurfacePageCreate = OfflineSurfaceIdentity & {
  workspaceId: string;
  parentId?: string | null;
  title?: string;
  icon?: string | null;
  linkInParent?: false;
};

export type OfflineSurfaceRowCreate = OfflineSurfaceIdentity & {
  title?: string;
  values?: Record<string, unknown>;
  links?: Record<string, string[]>;
  after?: string | null;
};

/** Events stream message. */
export interface SurfaceHint {
  type: "surface";
  pageId: string;
  seq: number;
}

// ---- Writes ----

export interface NewItem {
  id: SurfaceId;
  scopeId: SurfaceId;
  type: ItemType;
  order: OrderKey;
  payload: SurfacePayload;
}

export interface NewSheet {
  id: SurfaceId;
  kind: "sheet";
  order: OrderKey;
  height: number;
  paper: Paper;
}

/** A merge patch (RFC 7396): null removes a field. */
export type MergePatch = { [field: string]: unknown };

export type SurfaceMutation =
  | { op: "create"; item: NewItem }
  | { op: "update"; id: SurfaceId; baseRev: number; order?: OrderKey; payload?: MergePatch }
  | { op: "delete"; id: SurfaceId; baseRev: number }
  | { op: "addScope"; scope: NewSheet }
  | { op: "updateScope"; id: SurfaceId; baseRev: number; order?: OrderKey; height?: number; paper?: MergePatch }
  | { op: "deleteScope"; id: SurfaceId; baseRev: number; baseItemSeq: number }
  | { op: "restoreScope"; id: SurfaceId; baseRev: number }
  | { op: "duplicateScope"; sourceId: SurfaceId; id: SurfaceId; order: OrderKey; baseItemSeq?: number };

export interface SurfaceOperation {
  opId: SurfaceId;
  incarnation: string;
  generation: number;
  baseSeq: number;
  mutations: SurfaceMutation[];
}

export interface SurfaceOpsRequest {
  operations: SurfaceOperation[];
  /** Reserved. Omit in the first release. */
  continueOnFailure?: boolean;
}

export type ConflictCode =
  "rev_mismatch" | "item_deleted" | "item_exists" | "scope_deleted" | "scope_exists" | "scope_changed" | "scope_not_deleted" | "limit_exceeded";

export type RejectCode =
  | "stale_epoch"
  | "rebase_required"
  | "base_ahead"
  | "operation_id_reused"
  | "not_found"
  | "invalid_input"
  | "invalid_stroke"
  | "unsupported_item_type"
  | "too_large";

export type RequestErrorCode =
  | "invalid_input"
  | "unauthorized"
  | "bad_token"
  | "forbidden"
  | "token_not_allowed"
  | "token_read_only"
  | "guest_forbidden"
  | "guests_off"
  | "bad_origin"
  | "not_found"
  | "unsupported_page_type"
  | "surface_body_unavailable"
  | "resync_required"
  | "request_error"
  | "payload_too_large"
  | "locked"
  | "too_many_requests"
  | "internal"
  | "busy";

export type SurfaceRequestError =
  | ResyncRequired
  | { error: "unsupported_page_type"; message: string; pageType: string | null; body: string }
  | { error: Exclude<RequestErrorCode, "resync_required" | "unsupported_page_type">; message: string };

export type PublicSurfaceLinkError = { error: "link_expired" | "password_required"; message: string };

export type OfflineSurfaceCreateError =
  | { error: "stale_epoch"; message: string; incarnation: string }
  | { error: "idempotency_key_reused" | "page_id_unavailable"; message: string }
  | { error: "limit_exceeded"; message: string; limit: "offlinePageCreates" };

type ConflictTarget = { id: SurfaceId; retired: true } | null;
export type SurfaceConflict = {
  /** Index of the first failing mutation in the operation. */
  mutation: number;
  id: SurfaceId;
  baseRev?: number;
} & (
  | { target: "item"; current: { id: SurfaceId; scopeId: SurfaceId; rev: number; deleted: boolean } | ConflictTarget }
  | { target: "scope"; baseItemSeq?: number; current: { id: SurfaceId; rev: number; itemSeq: number; deleted: boolean } | ConflictTarget }
);

export interface AppliedTarget {
  id: SurfaceId;
  rev: number;
  deleted?: true;
}

export type CapacityLimit =
  | "sheetItems"
  | "sheetBytes"
  | "notebookSheets"
  | "retainedSheets"
  | "pageBytes"
  | "boardItems"
  | "boardBytes"
  | "issuedItemIds"
  | "issuedScopeIds"
  | "receiptsPerPage";

export type SurfaceOpResult =
  | {
      opId: SurfaceId;
      outcome: "applied";
      status: 200;
      replayed: boolean;
      items: AppliedTarget[];
      scopes: AppliedTarget[];
      duplicated?: { scopeId: SurfaceId; sourceId: SurfaceId; items: number }[];
    }
  | ({
      opId: SurfaceId;
      outcome: "conflict";
      status: 409;
      message: string;
    } & (
      | { error: Exclude<ConflictCode, "limit_exceeded">; conflicts: [SurfaceConflict] }
      | { error: "limit_exceeded"; conflicts: []; limit: CapacityLimit; retryAt?: string }
    ))
  | ({
      opId: SurfaceId;
      outcome: "rejected";
      message: string;
    } & (
      | { status: 400; error: "invalid_input" | "unsupported_item_type"; path: string }
      | { status: 400; error: "invalid_stroke"; path: string; strokeError: { code: string; offset: number } }
      | { status: 404; error: "not_found" }
      | { status: 409; error: "stale_epoch"; epoch: SurfaceEpoch }
      | { status: 409; error: "rebase_required"; lowWater: number }
      | { status: 409; error: "operation_id_reused" | "base_ahead" }
      | { status: 413; error: "too_large"; path: string }
    ))
  | { opId: SurfaceId; outcome: "skipped"; status: 424 };

/** Deliberately without seq, cursor or head: a write answer is not a pull. */
export interface SurfaceOpsResponse {
  results: SurfaceOpResult[];
}

// ---- Export archive ----

export interface SurfaceImportDestination {
  id: SurfaceId;
  workspaceId: string;
  parentId?: string | null;
}

export type SurfaceImportError =
  | { error: "unsupported_surface_version"; message: string }
  | { error: "unsupported_item_type"; message: string; itemType: string }
  | { error: "limit_exceeded"; message: string; limit: CapacityLimit | "offlinePageCreates" };

export interface SurfaceArchive {
  format: "nibloft-surface";
  version: 1;
  pageId: string;
  pageType: SurfacePageType;
  title: string;
  exportedAt: string;
  scopes: Pick<SurfaceScope, "id" | "kind" | "order" | "height" | "paper">[];
  items: Omit<SurfaceItem, "rev" | "bounds" | "createdBy" | "updatedAt">[];
}
