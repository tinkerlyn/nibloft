import { LocalDocument } from "../LocalDocument";
import { useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import { EditablePage } from "../edit/EditablePage";
import { LivePeople, useLiveReader } from "../live/LivePeople";
import { useEditorGate, type EditorGateInput } from "../edit/gate";
import { ReaderActions, usePageReader } from "../../downloads/ReaderActions";
import { reasons } from "../../downloads/messages";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import { ShellContext } from "../../shell/context";
import { ScrollerContext, type Scroller } from "../../tabs/scroller";
import { useLinkedPages, useOpenLinked } from "../linkedPages";
import type { Place } from "../places";
import { PageStatus } from "../UnsentStatus";
import { blockGap, DocumentBlock } from "./blocks";
import { JumpBody, useJump, type Jump } from "./jump";
import { loadDocument, type LoadedDocument } from "./load";
import { pathOf, type ReadBlock } from "./model";
import { useCardPreviews, usePageImages } from "./usePageImages";
import { ReaderContext, typeStyle, type Reader } from "./Prose";
import { Spot } from "./reveal";
import { readerState } from "./state";

/** Blocks drawn with the first frame; the rest follow a batch per frame, so a long page opens at once. */
export const FIRST_BATCH = 40;
export const NEXT_BATCH = 80;

const subscribeEmpty = () => () => {};

/** The account catalog's pages: titles for the read view, and the frame fields the editor's gate reads. */
export type CatalogPages = ReadonlyMap<string, { title: string; parentId?: string | null } & Partial<GateFrame>>;
type GateFrame = Pick<NonNullable<EditorGateInput["page"]>, "kind" | "pageType" | "role" | "locked">;

type Props = {
  pageId: string;
  pages: CatalogPages | undefined;
  otherwise: ReactNode;
  /**
   * The editor fills its parent (a full database row's page, under its properties) instead of the rest of the pane
   * below the page's cover and title.
   */
  fill?: boolean;
  /** Where in the page to open it: a search result, a task or a link to a block. The top when the page has no such place. */
  place?: Place;
  /** The scroll view the body is in, where the pane's own (`ScrollerContext`) is not it. */
  scroller?: Scroller;
};

/**
 * A page's body: the native editor where the gate allows it (`edit/gate.ts`), otherwise the read view as before. A page
 * created on this iPad whose draft has not retired keeps `LocalDocument`, so one page never has two editors.
 */
export function DocumentReader(props: Props) {
  return useDocumentEditable(props.pageId, props.pages) ? <EditableRoute {...props} /> : <ReadPage {...props} />;
}

/**
 * Whether the page opens in the native editor. Once it has, a change of the page's role or lock is the session's to
 * show, read-only with its banner, rather than a reason to swap the editor for the read view under the person.
 */
export function useDocumentEditable(pageId: string, pages: CatalogPages | undefined) {
  const gate = useEditorGate();
  const { account, profile } = useAccountPreferences();
  const documents = profile?.profile.descriptor.operations.documents;
  const issuer = account?.identity.issuer;
  const frame = pages?.get(pageId);
  const page = frame?.kind && frame.role ? { kind: frame.kind, pageType: frame.pageType ?? null, role: frame.role, locked: frame.locked } : undefined;
  const open = gate({ documents, page, issuer });
  const key = `${issuer ?? ""} ${pageId}`;
  const [opened, setOpened] = useState<string>();
  useEffect(() => {
    if (open) setOpened(key);
  }, [open, key]);
  return open || (opened === key && !!page && gate({ documents, issuer, page: { ...page, role: "editor", locked: false } }));
}

function ReadPage(props: Props) {
  return <ReadBody {...props} access={usePageReader(props.pageId)} live />;
}

function EditableRoute(props: Props) {
  const access = usePageReader(props.pageId);
  return (
    <EditablePage pageId={props.pageId} pages={props.pages} fill={props.fill} queue={access.queue} place={props.place} read={(local, editable) => <ReadBody {...props} access={access} local={local} editable={editable} />} />
  );
}

/**
 * `live`: the page is on screen here alone, not under the editor or in its place, so its live room is joined here and
 * its unsent edits are told of here. `editable`: the native editor takes the place of a draft that has gone over to it.
 */
function ReadBody({ pageId, pages, otherwise, place, scroller: own, access, local = true, live = false, editable = false }: Props & {
  access: ReturnType<typeof usePageReader>;
  local?: boolean;
  live?: boolean;
  editable?: boolean;
}) {
  const { queue, readiness } = access;
  const presentation = useAccountPresentation();
  const plugins = usePluginCatalog();
  const shell = useContext(ShellContext);
  const [loaded, setLoaded] = useState<{ pageId: string; queue: typeof queue; accessVersion: number; document: LoadedDocument | null }>();
  const accessVersion = useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, () => queue?.documentAccessVersion?.(pageId) ?? 0);
  const issuer = useAccountPreferences().account?.identity.issuer;

  // Read again when the download's state changes: a first copy, a newer version, or access lost.
  useEffect(() => {
    let current = true;
    if (!queue) return;
    void loadDocument(queue, pageId, issuer)
      .catch(() => null)
      .then((document) => {
        if (current)
          setLoaded((previous) =>
            previous?.document === document && previous.pageId === pageId && previous.queue === queue && previous.accessVersion === accessVersion
              ? previous : { pageId, queue, accessVersion, document },
          );
      });
    return () => {
      current = false;
    };
  }, [queue, pageId, readiness, issuer, accessVersion]);

  const document = loaded?.queue === queue && loaded?.pageId === pageId && loaded.accessVersion === accessVersion ? loaded.document : undefined;
  const peers = useLiveReader(pageId, queue, live && !!document);
  const images = usePageImages(queue, pageId, readiness, document?.blocks);

  const previews = useCardPreviews(queue, pageId, document?.version);
  const links = useLinkedPages(pageId, pages);
  const openLinked = useOpenLinked(links.find, shell?.open);
  const pane = useContext(ScrollerContext);
  const scroller = own ?? pane;
  const { jump, settled, jumpTo, jumpToKey } = useJump(queue, pageId, document, place, scroller);
  const reader = useMemo<Reader>(
    () => ({
      scheme: presentation.scheme,
      t: presentation.t,
      locale: presentation.locale,
      dateOrder: presentation.dateOrder,
      pageId,
      pageTitle: links.title,
      pageItem: links.item,
      // A link to a block of this page moves within it.
      openPage: openLinked && ((id, block) => (block && id === pageId ? jumpTo({ block }) : openLinked(id, block))),
      openItem: shell?.openItem,
      showBlock: jumpToKey,
      images,
      previews,
      plugins,
    }),
    [presentation, pageId, links, openLinked, shell, jumpTo, jumpToKey, images, previews, plugins],
  );

  const state = readerState({ queue: !!queue, document, readiness });
  const { scheme, t } = presentation;
  let content: ReactNode = state === "pending" ? null : otherwise;
  if (state === "blocks") {
    content = (
      <ReaderContext.Provider value={reader}>
        {live ? (
          <PageStatus pageId={pageId}>
            <LivePeople peers={peers} />
          </PageStatus>
        ) : (
          <LivePeople peers={peers} />
        )}
        {readiness.status === "incomplete" && (
          <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelSecondary[scheme] }]}>
            {t(reasons[readiness.reason])}
          </Text>
        )}
        <DocumentBody key={pageId} blocks={document!.blocks} jump={jump} scroller={scroller} settled={settled} />
      </ReaderContext.Provider>
    );
  }
  const loading = (
    <View style={styles.status} accessible accessibilityRole="progressbar" accessibilityLabel={t("common.loading")}>
      <ActivityIndicator color={colors.labelSecondary[scheme]} />
      <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelSecondary[scheme] }]}>
        {readiness.status === "downloading" && readiness.total > 0
          ? t("mobileDownloads.progress", { used: formatBytes(readiness.bytes), total: formatBytes(readiness.total) })
          : t("common.loading")}
      </Text>
    </View>
  );
  if (state === "loading") content = loading;
  else if (state === "load") content = <ReaderActions reader={access} />;
  // Under the editor the read view draws the page alone: the editor offers recovered text itself.
  if (!local) return content;
  // A draft waiting for its body shows the page loading, or why it cannot yet; never the body itself, which it is
  // offered again with, as text to edit, once its own read sees it.
  return <LocalDocument key={pageId} pageId={pageId} waiting={state === "load" ? content : loading} editor={editable}>{content}</LocalDocument>;
}

function formatBytes(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The page's blocks, mounted a batch per frame after the first screenful. A newer text keeps the place it is read at. */
function DocumentBody({ blocks, ...to }: { blocks: readonly ReadBlock[]; jump: Jump | undefined; scroller: Scroller | undefined; settled: () => void }) {
  const { scheme, t } = useContext(ReaderContext)!;
  const [shown, setShown] = useState(Math.min(blocks.length, FIRST_BATCH));
  useEffect(() => {
    if (shown >= blocks.length) return;
    const frame = requestAnimationFrame(() => setShown((count) => Math.min(blocks.length, count + NEXT_BATCH)));
    return () => cancelAnimationFrame(frame);
  }, [shown, blocks.length]);
  if (!blocks.length) {
    return <Text style={[typeStyle(typography.stateMessage), { color: colors.labelTertiary[scheme] }]}>{t("documentReader.empty")}</Text>;
  }
  return (
    <JumpBody {...to} style={styles.body}>
      {blocks.slice(0, shown).map((block, index) => (
        <Spot key={block.key} path={pathOf(block.key)} style={index ? { marginTop: blockGap(block) } : undefined}>
          <DocumentBlock block={block} />
        </Spot>
      ))}
    </JumpBody>
  );
}

const styles = StyleSheet.create({
  body: { paddingBottom: space[16] },
  status: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min },
});
