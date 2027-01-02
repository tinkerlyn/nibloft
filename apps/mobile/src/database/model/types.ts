import type { ActivityFilter, ActivityPage } from "../../reuse/activity";
import type { MobileCommandTarget } from "../../reuse/contracts";
import type { FilterKind, MobileDatabaseGroups, MobileDatabaseMembership, MobileDatabasePeople, MobileDatabaseRows, MobileDatabaseSection, PropertyType } from "../../reuse/database";
import type { PresentationDocument, PresentationPreview } from "../../reuse/presentation";
import type { LinkGroup, SetStructure } from "../../reuse/links";
import type { SectionFolds } from "../presentation/folds";
import type { KnownTab } from "../presentation/lastTab";
import type { ViewTarget } from "../view-config/command";
import type { RowPosition } from "./layout";
import type { GroupsState } from "./relatedGroups";
import type {
  CalcResult,
  CellValue,
  DatabaseRow,
  DatabaseProperty,
  DatabaseViewInfo,
  GroupAxis,
  RowGroup,
  MobileDatabaseCursor,
  NumberBy,
  NumberingPreview,
  SetPropertyMeaning,
  MobileDatabaseFrame,
  MobileDatabasePage,
  PropertiesView,
  RelatedRow,
  ViewContext,
} from "../../reuse/database";

export type DatabaseSelection = Readonly<
  { databaseId: string } & ({ owner?: never; rowId?: never } | { owner: { pageId: string; blockId: string }; rowId?: never } | { owner?: never; rowId: string })
>;

export type BeforeSend = (() => void | Promise<void>) & { checkAtDispatch?: () => void };
export type DatabaseTransport = {
  session(signal?: AbortSignal, beforeSend?: BeforeSend): Promise<string>;
  /** The session `session` last gave, while requests still go out for it. The server checks it with every request. */
  pinnedSession?(): string | undefined;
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
  /** The server advertises `operations.database.groups`: the rows of a related database a board has columns for. */
  supportsGroups?(): boolean;
  groups?(ask: { databaseId: string; property: string; viewId: string; cursor?: string; page?: string; section?: string }, session: string, signal?: AbortSignal): Promise<MobileDatabaseGroups>;
  /** The server advertises `operations.database.sections`: the view that a section on the page of a row shows. */
  supportsSections?(): boolean;
  section?(ask: { databaseId: string; page: string; section: string }, session: string, signal?: AbortSignal): Promise<MobileDatabaseSection>;
  /** The server advertises `operations.database.activity`: who changed what in a row, as the browser of the same person gets it. */
  supportsActivity?(): boolean;
  activity?(ask: { rowId: string; filter: ActivityFilter; cursor: string | null }, session: string, signal?: AbortSignal): Promise<ActivityPage>;
  /** The server advertises `operations.commands.rowPlace`: `row.setCells` takes a row's place in the manual order. */
  supportsRowPlace?(): boolean;
  supportsRowTemplates?(): boolean;
  /** The server advertises `operations.commands.linkChanges`: a relation cell can be written as the links to add and to remove. */
  supportsLinkChanges?(): boolean;
  /** The server advertises `operations.commands.manyRows`: many rows can be given the same values at once. */
  supportsManyRows?(): boolean;
  /** The server advertises `operations.database.itemKeys`: keys by project are set up and looked up from the device. */
  supportsItemKeys?(): boolean;
  /** What numbering by project gives, as it is or with other settings. */
  numbering?(databaseId: string, propertyId: string, numberBy: NumberBy | undefined, session: string, signal?: AbortSignal): Promise<NumberingPreview>;
  /** Sent at once and never queued. `write` names it: the same again is answered and not done twice. */
  setMeaning?(databaseId: string, propertyId: string, change: SetPropertyMeaning, write: { generation: string; id: string }, session: string): Promise<void>;
  /** The server advertises `operations.database.structure`: kinds of links are switched on and off from the device. */
  supportsStructure?(): boolean;
  /** Sent at once and never queued, as `setMeaning` is. */
  setStructure?(databaseId: string, change: SetStructure, write: { generation: string; id: string }, session: string): Promise<void>;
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

/** What a row waits for: how many rows, and what the first of them are called. */
export type RowBlockers = { count: number; named: { title: string; key?: string }[] };

export type ViewRow = {
  row: DatabaseRow;
  marks: Record<string, CellMark>;
  depth: number;
  childCount: number;
  context: boolean;
  /** Its place among the rows it is put in order with: those of its group or, in a tree, those under the same parent. */
  position?: RowPosition;
  /** Set while the row is blocked. */
  blockers?: RowBlockers;
};

/** `related`: the row of the related database that this group is. */
export type ViewGroup = { key: string; label: string; count: number; related?: RowGroup["related"] };
export type ViewSummary = { value: CalcResult | null; partial: boolean };
export type ViewInfo = {
  schema: DatabaseSchema;
  /** Shown in a section of this page. `within`: the relation in which its rows name the page. */
  shownAt?: { page: string; within?: string };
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
  /** For somebody who may make rows in some projects only: those of them that this iPad has a title for. */
  projects?: readonly { id: string; title: string }[];
  canEditCells: boolean;
  canConfigureViews?: boolean;
  /** Whether rows can be put in order by hand; a view with a sort shows its own order all the same. */
  canReorder: boolean;
  count: number;
  groups: ViewGroup[];
  subGroups: ViewGroup[];
  /** A board whose columns (`groupBy`) or rows of columns (`subGroupBy`) are the rows of a related database. */
  relatedGroups?: Partial<Record<GroupAxis, GroupsState>>;
  /** Cards that are in no column, because the board shows only some of the related rows. */
  leftOut?: number;
  /** The number of rows in each board cell (`boardCellKey(lane, column)`) and calendar day (`calendarDayKey(day)`). */
  cells?: Record<string, number>;
  summaries: Record<string, ViewSummary>;
  groupSummaries?: Record<string, Record<string, ViewSummary>>;
  rollupTargets: Record<string, DatabaseProperty | null>;
  timeZone?: string;
  /** What the rows and people are called that options are offered for. Absent where every option is for all rows. */
  offerNames?: OfferNames;
  partial: boolean;
};

export type RowProperties = { workspaceId: string; view: PropertiesView; canChange: boolean };

/**
 * How the row's page is arranged, with changes made here, what is folded and which tab was last chosen on this iPad. `document`
 * null: the standard page.
 */
export type RowArrangement = { document: PresentationDocument | null; folds: SectionFolds; lastTab?: KnownTab };

export type ViewWindow = {
  /** A row page can use a narrower grant than the cached source database. */
  rowOrigin?: { individual: boolean; databaseCached: boolean; databaseHasRow: boolean };
  rowProperties?: RowProperties;
  /** Of a row's page. */
  arrangement?: RowArrangement;
  /** Of a row's page, in a database with a kind of link: one group for each kind, also without links. */
  links?: LinkGroup[];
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

/** A related database as the settings of a board need it: its name and what its rows can be filtered by. */
export type RelatedColumns = { title: string; properties: DatabaseProperty[] };

/** What the rows and people are called that conditions name. */
export type OfferNames = { related: Record<string, RelatedRow>; people: Record<string, string> };

export type ViewEditorOptions = {
  people: Record<string, string>;
  /** The rows that relations and filters name, as far as this iPad knows them. */
  related: Record<string, RelatedRow>;
  /** Named by a filter as the server sent it, without a title: rows this account can't see, or that are gone. */
  hiddenRows: readonly string[];
  /** By which the options are found that are offered in a view with these filters. Absent: all are. */
  offers?: Pick<ViewContext, "rows" | "me" | "page">;
  pageTypes: string[];
  filterKinds: Record<string, FilterKind>;
  calculationTypes: Record<string, PropertyType>;
};
