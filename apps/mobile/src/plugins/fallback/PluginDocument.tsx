import { Fragment, useEffect, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import * as Y from "yjs";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, radius, space, typography } from "../../design/tokens";
import { useDownloadQueue, usePageReadiness } from "../../downloads/context";
import { bindDocument, DOCUMENT_FIELD, type Block } from "../../reuse/document";
import { usePluginCatalog } from "../usePluginCatalog";
import type { PluginCatalog } from "./catalog";
import { documentPlugin, hasPluginContent, markPlugins } from "./document";
import { BrowserHandoff } from "./BrowserHandoff";

type Queue = NonNullable<ReturnType<typeof useDownloadQueue>>;
type DocumentSnapshot = NonNullable<Awaited<ReturnType<Queue["readDocument"]>>>;
const projections = new WeakMap<Queue, Map<string, { shown: string; blocks: readonly Block[] }>>();

function cachedProjection(queue: Queue, pageId: string, snapshot: DocumentSnapshot) {
  let pages = projections.get(queue);
  if (!pages) projections.set(queue, (pages = new Map()));
  const cached = pages.get(pageId);
  if (cached?.shown === snapshot.shown) return cached.blocks;
  const blocks = projectDocument(snapshot.body);
  pages.delete(pageId);
  if (pages.size >= 4) pages.delete(pages.keys().next().value!);
  pages.set(pageId, { shown: snapshot.shown, blocks });
  return blocks;
}

export async function readPluginProjection(queue: Queue, pageId: string) {
  // Verified Yjs v1 snapshots store node names and mark keys as UTF-8.
  // The prefix filters out ordinary snapshots before they cross the SQLite
  // bridge; the cached projection identifies actual plugin content.
  const snapshot = await queue.readDocument(pageId, true);
  return snapshot ? cachedProjection(queue, pageId, snapshot) : undefined;
}

export function projectDocument(bytes: Uint8Array) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
    const model = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD), undefined, { toggles: false });
    try {
      return model.project().blocks;
    } finally {
      model.destroy();
    }
  } finally {
    doc.destroy();
  }
}

export function PluginBlock({ plugin, pageId }: { plugin: string; pageId: string }) {
  const { scheme, t } = useAccountPresentation();
  return (
    <View style={[styles.placeholder, { backgroundColor: colors.fillSecondary[scheme], borderColor: colors.separator[scheme] }]}>
      <Text style={{ color: colors.labelPrimary[scheme], fontSize: typography.contentBody.size }}>{plugin}</Text>
      <Text style={{ color: colors.labelSecondary[scheme], fontSize: typography.contentBody.size }}>{t("mobilePlugins.blockOnWeb")}</Text>
      <BrowserHandoff pageId={pageId} />
    </View>
  );
}

export function PluginDocumentBlocks({ blocks, catalog, pageId }: { blocks: readonly Block[]; catalog?: PluginCatalog; pageId: string }) {
  const { scheme, t } = useAccountPresentation();
  const ink = { color: colors.labelPrimary[scheme] };
  return (
    <View style={styles.blocks}>
      {blocks.map((block) => {
        if (block.kind === "opaque-block") {
          const plugin = documentPlugin(block.name, catalog);
          return plugin ? (
            <PluginBlock key={block.ref} plugin={plugin.name} pageId={pageId} />
          ) : (
            <Text key={block.ref} style={ink}>
              {t("mobilePlugins.protectedBlock", { type: block.name })}
            </Text>
          );
        }
        if (block.kind === "block") return <PluginDocumentBlocks key={block.ref} blocks={block.children} catalog={catalog} pageId={pageId} />;
        const placeholders = new Set<string>();
        const prose = block.inline.map((part) => {
          if (part.kind === "text") {
            markPlugins(part, catalog).forEach((name) => placeholders.add(name));
            return part.text;
          }
          if (part.kind === "hard-break") return "\n";
          if (part.kind === "opaque-inline") {
            const plugin = documentPlugin(part.name, catalog);
            if (plugin) placeholders.add(plugin.name);
            return plugin?.name ?? part.name;
          }
          return part.name;
        });
        return (
          <Fragment key={block.ref}>
            <Text accessibilityRole={block.name === "heading" ? "header" : "text"} style={[styles.prose, ink]}>
              {prose.join("")}
            </Text>
            {[...placeholders].map((name) => (
              <PluginBlock key={name} plugin={name} pageId={pageId} />
            ))}
          </Fragment>
        );
      })}
    </View>
  );
}

export function DownloadedPluginDocument({ pageId, otherwise }: { pageId: string; otherwise: ReactNode }) {
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId);
  const catalog = usePluginCatalog();
  const [loaded, setLoaded] = useState<{ pageId: string; queue: typeof queue; blocks: readonly Block[] }>();
  useEffect(() => {
    void queue?.recordOpen(pageId).catch(() => undefined);
  }, [queue, pageId]);

  useEffect(() => {
    let current = true;
    if (!queue) return;
    void readPluginProjection(queue, pageId)
      .then((blocks) => {
        if (current) setLoaded(blocks ? { queue, pageId, blocks } : undefined);
      })
      .catch(() => {
        if (current) setLoaded(undefined);
      });
    return () => {
      current = false;
    };
  }, [queue, pageId, readiness]);
  const blocks = queue && loaded?.queue === queue && loaded.pageId === pageId ? loaded.blocks : undefined;
  return blocks && hasPluginContent(blocks, catalog) ? <PluginDocumentBlocks blocks={blocks} catalog={catalog} pageId={pageId} /> : otherwise;
}

const styles = StyleSheet.create({
  blocks: { gap: space[2] },
  prose: { fontSize: typography.contentBody.size },
  placeholder: { padding: space[2], gap: space[1], borderRadius: radius.control, borderWidth: StyleSheet.hairlineWidth },
});
