import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { ConnectionError } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { PageAction } from "../../design/PageAction";
import { space } from "../../design/tokens";
import { DiscoveryText } from "../../library/DiscoveryViews";
import type { DatabaseRow } from "../../reuse/database";
import type { ViewSection as Section } from "../../reuse/presentation";
import { GutterFree } from "../../shell/GutterFrame";
import { DatabaseView } from "../DatabasePage";
import type { DatabaseModel, DatabaseSelection } from "../model";
import type { SectionShown } from "../model/sectionViews";
import { ProjectionStatus, useProjection } from "../ProjectionAction";
import { SectionHeading } from "../PropertySections";
import { useDatabase } from "../useDatabase";
import { SeenContext, useSeen } from "./seen";

/** What the app does for the rows of a database that is shown on the page of another one's row. */
export type ShownRows = {
  rowTypes: readonly string[];
  open: (databaseId: string, rowId?: string) => void;
  inspect: (databaseId: string, rowId: string) => void;
  canEdit: (rowId: string) => boolean;
  duplicate?: (databaseId: string, row: DatabaseRow) => (() => void) | undefined;
};

type Props = {
  identity: AccountIdentity;
  section: Section;
  /** The database that the page is a row of, and the page. */
  host: string;
  pageId: string;
  /** What the shown database is called, as far as the sidebar knows it. */
  title?: string;
  /** They have a part of it only: the whole isn't a place for them to open. */
  partial?: boolean;
  folded: boolean;
  onFold: () => void;
  /** The text above it isn't there yet. */
  waits: boolean;
  online: boolean;
  outdated?: () => Promise<unknown>;
  weekStartsOn: 0 | 1;
  rows: ShownRows;
  send: () => void;
  /** Somebody types in a cell of it, until the returned function is called. */
  onEditing: () => () => void;
};

/**
 * A view of a database as a section of a row's page: adapted from `ViewSectionBody` in apps/web/src/database/ViewSection.tsx. It is
 * the view itself, of the copy of its database that every other place of the app reads, so that a card is opened, moved and made in
 * it as there, with and without a connection.
 */
export function ViewSection({ section, title, partial, folded, onFold, waits, ...rest }: Props) {
  const { t, scheme } = useAccountPresentation();
  const [known, setKnown] = useState<string>();
  const [lost, setLost] = useState(false);
  const { databaseId } = section;
  useEffect(() => {
    setKnown(undefined);
    setLost(false);
  }, [databaseId, section.id]);
  // Somebody who can't open the database is not sent the section. One who loses it meanwhile sees nothing of it.
  if (lost && !folded) return null;
  const open = t("linkedView.openOriginal");
  return (
    <View style={styles.section}>
      <View style={styles.head}>
        <View style={styles.heading}>
          <SectionHeading title={section.title || known || title || t("common.untitled")} folded={folded} inspector={false} onPress={onFold} />
        </View>
        {!partial && <PageAction scheme={scheme} label={open} symbol="arrow.up.forward.square" onPress={() => rest.rows.open(databaseId)} />}
      </View>
      {!folded && <WhenSeen key={`${databaseId} ${section.id}`} section={section} waits={waits} onTitle={setKnown} onLost={setLost} {...rest} />}
    </View>
  );
}

type BodyProps = Omit<Props, "title" | "partial" | "folded" | "onFold" | "waits"> & { onTitle: (title: string) => void; onLost: (lost: boolean) => void };

/** Neither the copy of the database nor the view is asked for before the place of the section is in sight. */
function WhenSeen({ waits, ...props }: BodyProps & { waits: boolean }) {
  const { place, seen, onLayout } = useSeen(waits);
  return (
    <View ref={place} onLayout={onLayout} style={styles.place}>
      {seen && <Body {...props} />}
    </View>
  );
}

function Body({ identity, section, host, pageId, online, outdated, weekStartsOn, rows, send, onEditing, onTitle, onLost }: BodyProps) {
  const { t } = useAccountPresentation();
  const page = useContext(SeenContext);
  const { databaseId, viewId, within } = section;
  const selection = useMemo(() => ({ databaseId }), [databaseId]);
  const { model, failed } = useDatabase(identity, selection);
  const { shown, asking, retry } = useSectionView(model, { section, host, pageId, online, onLost });
  const name = shown?.title;
  useEffect(() => {
    if (name) onTitle(name);
  }, [name, onTitle]);
  const view = shown?.view;
  const made = shown?.made ? (view ?? undefined) : undefined;
  const at = useMemo(() => ({ page: pageId, within, view: made }), [pageId, within, made]);
  const paneHeight = useCallback(
    () => new Promise<number>((done) => (page?.pane.current ? page.pane.current.measureInWindow((_x, _y, _width, height) => done(height)) : done(0))),
    [page],
  );
  if (shown && view === null) return <DiscoveryText>{t("view.sectionGone")}</DiscoveryText>;
  if (shown?.columnGone) return <DiscoveryText>{t("view.sectionColumnGone")}</DiscoveryText>;
  if (!shown || !view) return <Waiting {...{ model, selection, online, failed, retry }} view={!!shown} asking={asking} />;
  return (
    <GutterFree>
      <DatabaseView
        identity={identity}
        databaseId={databaseId}
        title={name ?? ""}
        online={online}
        outdated={outdated}
        weekStartsOn={weekStartsOn}
        rowTypes={rows.rowTypes.filter((type) => type !== "file")}
        viewId={viewId}
        selectView={ignore}
        openRow={(rowId, other = databaseId) => rows.open(other, rowId)}
        inspectRow={(rowId) => rows.inspect(databaseId, rowId)}
        canEditRow={rows.canEdit}
        duplicateRow={rows.duplicate && ((row) => rows.duplicate!(databaseId, row))}
        send={send}
        selection={selection}
        model={model}
        failed={failed}
        section={{ at, paneHeight, onEditing }}
      />
    </GutterFree>
  );
}

const ignore = () => undefined;

type WaitingProps = {
  model?: DatabaseModel;
  selection: DatabaseSelection;
  online: boolean;
  failed: boolean;
  /** The copy is there, and only the view isn't. */
  view: boolean;
  asking: boolean;
  retry: () => void;
};

function Waiting({ model, selection, online, failed, view, asking, retry }: WaitingProps) {
  // The copy is loaded, and followed, by whoever shows it: the view, once it is there.
  const copy = useProjection({ model, selection, online });
  if (!online) return <ProjectionStatus message="mobileView.sectionNeedsConnection" />;
  if (failed) return <ProjectionStatus message="mobileDatabase.loadFailed" />;
  if (!view) return <ProjectionStatus {...copy} />;
  return asking ? <ProjectionStatus message="common.loading" /> : <ProjectionStatus message="mobileDatabase.loadFailed" retry={retry} />;
}

/** So long after an answer that didn't come, and twice as long after each further one. */
const PAUSE = 2_000;
/** After so many in a row nothing is asked by itself any more, until the section is opened again or one of the reasons below comes. */
const TRIES = 6;

/**
 * The view of a section. One that was made for it is asked for when the section is opened, when a connection is back and whenever the
 * copy of the database got something new: never by a clock, but a few times after a failure, and not before the server wants it.
 */
function useSectionView(
  model: DatabaseModel | undefined,
  { section: { id, databaseId, viewId, within }, host, pageId, online, onLost }: Pick<BodyProps, "section" | "host" | "pageId" | "online" | "onLost">,
) {
  const [shown, setShown] = useState<SectionShown>();
  const [asking, setAsking] = useState(true);
  const failures = useRef(0);
  const notBefore = useRef(0);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    setShown(undefined);
    return model?.sectionViews.observe(databaseId, viewId, { page: pageId, within }, setShown);
  }, [model, databaseId, viewId, pageId, within]);
  const due = online && shown?.made && !shown.unsent ? shown.watermark : undefined;
  useEffect(() => {
    if (!model || due === undefined) return;
    const controller = new AbortController();
    let again: ReturnType<typeof setTimeout> | undefined;
    const askIn = (pause: number) => void (again = setTimeout(() => setTurn((count) => count + 1), Math.min(2_147_483_647, pause)));
    const held = notBefore.current - Date.now();
    if (held > 0) {
      askIn(held);
      return () => clearTimeout(again);
    }
    setAsking(true);
    void model.sectionViews.ask(databaseId, viewId, { host, page: pageId, section: id }, controller.signal).then(
      (there) => {
        if (controller.signal.aborted) return;
        onLost(!there);
        failures.current = 0;
        setAsking(false);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setAsking(false);
        notBefore.current = Date.now() + ((error instanceof ConnectionError && error.details.retryAfterMs) || 0);
        const pause = PAUSE * 2 ** failures.current++;
        if (failures.current < TRIES) askIn(pause);
      },
    );
    return () => {
      controller.abort();
      clearTimeout(again);
    };
  }, [model, databaseId, viewId, host, pageId, id, due, turn, onLost]);
  return { shown, asking, retry: useCallback(() => setTurn((count) => count + 1), []) };
}

const styles = StyleSheet.create({
  section: { gap: space[1] },
  head: { flexDirection: "row", alignItems: "center", gap: space[1] },
  heading: { flex: 1, minWidth: 0 },
  place: { minHeight: 1 },
});
