import { useCallback, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { space } from "../../design/tokens";
import { DiscoveryButton, DiscoveryRow, DiscoveryText, LinkNotice } from "../../library/DiscoveryViews";
import type { DiscoveryPage, DiscoveryReplica } from "../../library/replica";
import { discoveryEmptyMessage, useDiscovery } from "../../library/useDiscovery";
import { useLinkedFrom, type ListedRow } from "../../pageLinks/LinkGroups";
import { SectionHeading } from "../PropertySections";

type Props = {
  pageId: string;
  source?: DiscoveryReplica;
  title: string;
  folded: boolean;
  onFold: () => void;
  /** Where nothing links here, nothing is said of it: on the tab with the text, as on the web. */
  quiet: boolean;
  open: (id: string, databaseId?: string) => void;
};

/** The pages that link to an item, as a section of its page. The same list is beside every page (`BacklinksPanel`). */
export function BacklinksSection({ pageId, source, title, folded, onFold, quiet, open }: Props) {
  const { t } = useAccountPresentation();
  // One page of them after the other, all from this iPad's copy.
  const [pages, setPages] = useState(1);
  const read = useCallback(
    async (source: DiscoveryReplica, signal: AbortSignal) => {
      const rows: { page: DiscoveryPage; excerpt: string }[] = [];
      let next: number | null = 0;
      let last;
      for (let count = 0; count < pages && next !== null; count++) {
        last = await source.backlinks(pageId, next, signal);
        if (last.status !== "ready") return { ...last, rows: [] };
        rows.push(...last.rows);
        next = last.next;
      }
      return { ...last!, rows, next };
    },
    [pageId, pages],
  );
  const result = useDiscovery(source, read);
  // While more are read, those stay.
  const [kept, setKept] = useState<typeof result>();
  useEffect(() => {
    if (result) setKept(result);
  }, [result]);
  const data = (result ?? kept)?.data;
  const found: ListedRow[] = data?.rows ?? [];
  const linked = useLinkedFrom(pageId, found);
  const more = data?.next != null;
  const rows = more ? found : [...found, ...linked.rows];
  const notice = data?.status === "ready" ? data.linkNotice : undefined;
  if (quiet && !rows.length) return null;
  return (
    <View style={styles.section}>
      <SectionHeading
        title={title || (rows.length && !more ? t("backlinks.title", { count: rows.length }) : t("mobileDiscovery.backlinks"))}
        folded={folded}
        inspector={false}
        onPress={onFold}
      />
      {!folded && (
        <>
          <LinkNotice notice={notice} retry={source?.retryLinks} />
          {source && !source.supportsServerLinks() && <DiscoveryText>{t("mobileDiscovery.linksUnavailable")}</DiscoveryText>}
          {!rows.length && !notice && (
            <DiscoveryText>
              {data?.status === "ready" ? t("backlinks.none") : t(discoveryEmptyMessage(!!source, result, "mobileDiscovery.noLinks"))}
            </DiscoveryText>
          )}
          {rows.map(({ page, excerpt, entry }) => (
            <DiscoveryRow
              key={page.id}
              inspector
              page={page}
              details={[excerpt]}
              onPress={() => (entry ? linked.open(entry) : open(page.id, page.kind === "row" ? (page.parentId ?? undefined) : undefined))}
            />
          ))}
          {more && <DiscoveryButton title={t("mobileDiscovery.next")} onPress={() => setPages(pages + 1)} />}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ section: { gap: space[1] } });
