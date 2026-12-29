import type { MobileCommandTarget } from "../../reuse/contracts";
import type { FilterKind, MobileDatabaseMembership, MobileDatabasePeople, MobileDatabaseRows, PropertyType } from "../../reuse/database";
import type { PresentationDocument, PresentationPreview } from "../../reuse/presentation";
import type { SectionFolds } from "../presentation/folds";
import type { ViewTarget } from "../view-config/command";
import type {
  CalcResult,
  CellValue,
  DatabaseRow,
  DatabaseProperty,
  DatabaseViewInfo,
  MobileDatabaseCursor,
  NumberBy,
  NumberingPreview,
  SetPropertyMeaning,
  MobileDatabaseFrame,
  MobileDatabasePage,
  PropertiesView,
  RelatedRow,
} from "../../reuse/database";

export type DatabaseSelection = Readonly<
  { databaseId: string } & ({ owner?: never; rowId?: never } | { owner: { pageId: string; blockId: string }; rowId?: never } | { owner?: never; rowId: string })
>;

export type BeforeSend = (() => void | Promise<void>) & { checkAtDispatch?: () => void };
export type DatabaseTransport = {
  session(signal?: AbortSignal, beforeSend?: BeforeSend): Promise<string>;
  supportsViews?(): boolean;
  /** The server advertises `operations.database.people`: the person picker's directory for a database or shared row. */
  supportsPeople?(): boolean;
  /** The directory, or `notModified` when `etag` still names it. Older servers have neither method. */
  people?(
    selection: Pick<DatabaseSelection, "databaseId" | "rowId">,
    session: string,
    etag: string | undefined,
    signal?: AbortSignal,
  ): Promise<MobileDatabasePeople | { notModified: true }>;
  /** The server advertises `operations.database.membership`: rows and order of saved views the device cannot evaluate. */
  supportsMembership?(): boolean;
  /** Membership of up to eight saved views, or `notModified` when `etag` (their kept revisions joined) still holds. */
  membership?(
    selection: Pick<DatabaseSelection, "databaseId" | "owner">,
    views: readonly string[],
    session: string,
    etag: string | undefined,
    signal?: AbortSignal,
  ): Promise<MobileDatabaseMembership | { notModified: true }>;
  /** The server advertises `operations.database.rowSearch`: rows of a related database by their title or key. */
  supportsRowSearch?(): boolean;
  rows?(databaseId: string, text: string, session: string, signal?: AbortSignal): Promise<MobileDatabaseRows>;
  /** The server advertises `operations.database.itemKeys`: keys by project are set up and looked up from the device. */
  supportsItemKeys?(): boolean;
  /** What numbering by project gives, as it is or with other settings. */
  numbering?(databaseId: string, propertyId: string, numberBy: NumberBy | undefined, session: string, signal?: AbortSignal): Promise<NumberingPreview>;
  /** Sent at once and never queued. `write` names it: the same again is answered and not done twice. */
  setMeaning?(databaseId: string, propertyId: string, change: SetPropertyMeaning, write: { generation: string; id: string }, session: string): Promise<void>;
  presentationRevision?(databaseId: string, session: string, signal?: AbortSignal, beforeSend?: BeforeSend): Promise<MobileCommandTarget & { incarnation: string }>;
  /** In how many views the columns with new conditions go away. Changes nothing. */
  presentationPreview?(databaseId: string, document: PresentationDocument, session: string, signal?: AbortSignal): Promise<PresentationPreview>;
  viewRevisions?(view: ViewTarget, session: string, signal: AbortSignal, beforeSend?: BeforeSend): Promise<MobileCommandTarget & { incarnation: string }>;
  page(
    selection: DatabaseSelection,
    mode: "projection" | "changes",
    session: string,
    cursor?: MobileDatabaseCursor,
    signal?: AbortSignal,
    pendingCommands?: readonly string[],
    beforeSend?: BeforeSend,
    /** Asks for the proofs of the columns also when nothing changed. */
    proofs?: boolean,
  ): Promise<MobileDatabasePage>;
};

export type DatabaseSchema = Extract<MobileDatabaseFrame, { type: "schema" }>;
export type RowFrame = Extract<MobileDatabaseFrame, { type: "row" }> & {
  /** Locally retained, signed observations from covered two-way relation receipts. */
  twinRevisions?: Record<string, string>;
};
export type CellMark = {
  source: "server" | "missing";
  partial: "unavailable" | "plugin-function" | "different-result" | "revision";
  stale: boolean;
};

export type ViewRow = {
  row: DatabaseRow;
  marks: Record<string, CellMark>;
  depth: number;
  childCount: number;
  context: boolean;
};

export type ViewGroup = { key: string; label: string; count: number };
export type ViewSummary = { value: CalcResult | null; partial: boolean };
export type ViewInfo = {
  schema: DatabaseSchema;
  view: DatabaseViewInfo | null;
  views: readonly DatabaseViewInfo[];
  /**
   * `local`: this iPad filters and sorts the view. `server`: it cannot, and shows the server's list of the view's rows in
   * the browser's order as of the last sync (archive issue 246). `disabled`: it cannot and has no list (an older server,
   * not read yet, or `orderingLimit`): every row in manual order, which the view must say.
   */
  ordering: "local" | "server" | "disabled";
  /** With `disabled`: the server said the view has more rows than a list may hold. */
  orderingLimit?: "too_large";
  evaluatedAt: number;
  serverEvaluatedAt: number;
  canCreate: boolean;
  canEditCells: boolean;
  canConfigureViews?: boolean;
  canReorder: false;
  count: number;
  groups: ViewGroup[];
  subGroups: ViewGroup[];
  /** The number of rows in each board cell (`boardCellKey(lane, column)`) and calendar day (`calendarDayKey(day)`). */
  cells?: Record<string, number>;
  summaries: Record<string, ViewSummary>;
  groupSummaries?: Record<string, Record<string, ViewSummary>>;
  rollupTargets: Record<string, DatabaseProperty | null>;
  timeZone?: string;
  partial: boolean;
};

export type RowProperties = { workspaceId: string; view: PropertiesView; canChange: boolean };

/** How the row's page is arranged, with changes made here, and what is folded on this iPad. `document` null: the standard page. */
export type RowArrangement = { document: PresentationDocument | null; folds: SectionFolds };

export type ViewWindow = {
  /** A row page can use a narrower grant than the cached source database. */
  rowOrigin?: { individual: boolean; databaseCached: boolean; databaseHasRow: boolean };
  rowProperties?: RowProperties;
  /** Of a row's page. */
  arrangement?: RowArrangement;
  info: ViewInfo;
  rows: ViewRow[];
  people: Record<string, string>;
  related: Record<string, RelatedRow>;
};

export type ViewChange = {
  /** null: reload the window. An array identifies rows with changed data or membership. */
  rows: string[] | null;
  layout: boolean;
  /** The projection was purged or access was invalidated. Displayed values must be cleared immediately. */
  unavailable?: true;
};

export type CellEdits = { [propertyId: string]: CellValue };
export type RowCreate = {
  id: string;
  title?: string;
  values?: CellEdits;
  links?: Record<string, string[]>;
  after?: string | null;
  pageType?: "document" | "notebook" | "whiteboard";
};
export type RelatedRowDraft = { id: string; title: string };

export type ViewEditorOptions = {
  people: Record<string, string>;
  /** The rows that relations and filters name, as far as this iPad knows them. */
  related: Record<string, RelatedRow>;
  /** Named by a filter as the server sent it, without a title: rows this account can't see, or that are gone. */
  hiddenRows: readonly string[];
  pageTypes: string[];
  filterKinds: Record<string, FilterKind>;
  calculationTypes: Record<string, PropertyType>;
};
