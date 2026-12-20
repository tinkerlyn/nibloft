import { useEffect, useState, type ReactNode } from "react";
import { Alert, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import type { AccountIdentity } from "../connection/types";
import type { MessageKey } from "../reuse/i18n";
import type { PageFrame } from "../sync/types";
import type { Replica } from "../storage";
import { replicaStorage } from "../storage/expo";
import { pageTitle, type Translate } from "../sidebar/model";
import { PAPER_KINDS, type PaperKind } from "./sync/sheets";
import { discardRefusedInk, discardSetAsideInk, groupRefusedInk, readRefusedInk, type RefusedInk, type SetAsideInk } from "./sync/refused";

/**
 * Notebook and Whiteboard work this iPad could not send, for Changes not sent: gestures and sheet operations the
 * server refused (kept off the page, `state = 'failed'`) and those set aside because the page itself changed (a
 * restore, the trash, a lost share: `ink_recovery`). Each says what it was and why it was not sent, and can be
 * discarded. Nothing here is retried on its own. Payloads are never read into JavaScript: SQLite summarizes them.
 */

/** Refused Notebook and Whiteboard work of the account, kept current. */
export function useRefusedInk(identity: AccountIdentity) {
  const [state, setState] = useState<{ replica?: Replica; entries: RefusedInk[] }>({ entries: [] });
  useEffect(() => {
    setState({ entries: [] });
    let current = true;
    let detach: (() => void) | undefined;
    void replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId }).then(
      (replica) => {
        if (!current) return;
        let version = 0;
        const refresh = () => {
          const mine = ++version;
          void replica.readSnapshot(readRefusedInk).then(
            (entries) => current && mine === version && setState({ replica, entries }),
            () => current && mine === version && setState({ replica, entries: [] }),
          );
        };
        detach = replica.subscribe(({ changes }) => {
          if (changes.some(({ table }) => table === "surface_ink_ops" || table === "ink_recovery")) refresh();
        });
        refresh();
      },
      () => undefined,
    );
    return () => {
      current = false;
      detach?.();
    };
  }, [identity]);
  return {
    entries: state.entries,
    /** One refused operation, or all the work of a page set aside as a whole. */
    discard: (entry: RefusedInk | SetAsideInk) =>
      !state.replica
        ? Promise.resolve()
        : "sequence" in entry
          ? discardRefusedInk(state.replica, entry.sequence, entry.pageId)
          : discardSetAsideInk(state.replica, entry.pageId),
  };
}

const PAPER_LABELS = { blank: "notebook.paperBlank", ruled: "notebook.paperRuled", grid: "notebook.paperGrid", dotted: "notebook.paperDotted" } as const;
const sheetOps = new Set(["addScope", "updateScope", "deleteScope", "restoreScope"]);

/** What the operation was, in a few words. */
export function refusedLabel(entry: RefusedInk, t: Translate): string {
  if (entry.ops.includes("deleteScope")) return t("notebook.deleteSheet");
  if (entry.ops.includes("restoreScope")) return t("mobileNotebook.restoreSheet");
  if (entry.ops.includes("addScope")) return t("notebook.addSheet");
  if (entry.ops.includes("updateScope")) {
    if (entry.paper) {
      const kind = (PAPER_KINDS as readonly string[]).includes(entry.paper) ? (entry.paper as PaperKind) : "blank";
      return t("mobileNotebook.paperChange", { paper: t(PAPER_LABELS[kind]) });
    }
    return t("mobileNotebook.moveSheet");
  }
  return t("mobileNotebook.handwriting");
}

/** Why it was not sent, and what that means for the person. */
export function refusedMessage(entry: RefusedInk, t: Translate): string {
  const sheet = entry.ops.some((op) => sheetOps.has(op));
  const key: MessageKey = entry.detached
    ? "mobileNotebook.refusedDetached"
    : entry.error === "invalid_input" && entry.ops.includes("deleteScope")
      ? // Another device deleted the other sheets first: the server keeps the last one.
        "notebook.lastSheet"
      : entry.error === "scope_changed"
      ? entry.ops.includes("deleteScope")
        ? "mobileNotebook.refusedWritten"
        : "mobileNotebook.refusedRestored"
      : entry.error === "scope_deleted"
        ? "mobileNotebook.refusedDeleted"
        : entry.error === "rev_mismatch" || entry.error === "scope_not_deleted" || entry.error === "scope_exists"
          ? sheet
            ? "mobileNotebook.refusedChanged"
            : "mobileNotebook.refusedStroke"
          : entry.error === "item_deleted" || entry.error === "item_exists"
            ? "mobileNotebook.refusedStroke"
            : entry.error === "limit_exceeded"
              ? entry.ops.includes("addScope") || entry.ops.includes("restoreScope")
                ? "mobileNotebook.refusedFull"
                : "mobileNotebook.refusedLimit"
              : entry.error === "not_found"
                ? "mobileNotebook.refusedGone"
                : entry.error === "dependency_failed"
                  ? "mobileView.dependencyFailed"
                  : entry.error === "rebase_conflict"
                    ? "mobileNotebook.refusedStale"
                    : entry.error === "too_large"
                      ? "surfaceSync.tooLarge"
                      : "surfaceSync.invalid";
  return t(key);
}

/** What Discard deletes from this iPad, for its confirmation. */
export function discardMessage(entry: RefusedInk | SetAsideInk, page: string, t: Translate): string {
  if (!("sequence" in entry)) return t("mobileNotebook.discardPage", { count: entry.count, page });
  return entry.ops.some((op) => sheetOps.has(op))
    ? t("mobileNotebook.discardSheet", { change: refusedLabel(entry, t) })
    : t("mobileNotebook.discardHandwriting");
}

/**
 * The entries of Changes not sent: each operation the server refused, and one entry per page for work set aside
 * because the whole page changed, each with Discard.
 */
export function InkRefusals({
  entries,
  pages,
  t,
  button,
  style,
  titleStyle,
  textStyle,
  onDiscard,
}: {
  entries: readonly RefusedInk[];
  pages: ReadonlyMap<string, PageFrame>;
  t: Translate;
  button: (label: string, press: () => void) => ReactNode;
  style: StyleProp<ViewStyle>;
  titleStyle: StyleProp<TextStyle>;
  textStyle: StyleProp<TextStyle>;
  onDiscard(entry: RefusedInk | SetAsideInk): Promise<unknown>;
}) {
  return groupRefusedInk(entries).map((entry) => {
    const page = pages.get(entry.pageId);
    const title = page ? pageTitle(page, t) : t("common.untitled");
    const single = "sequence" in entry;
    return (
      <View key={single ? entry.sequence : "page:" + entry.pageId} style={style}>
        <Text style={titleStyle}>{title}</Text>
        <Text style={textStyle}>{single ? refusedLabel(entry, t) : t("mobileNotebook.setAside", { count: entry.count })}</Text>
        <Text style={textStyle}>{single ? refusedMessage(entry, t) : t("mobileNotebook.refusedDetached")}</Text>
        {button(t(single ? "mobileSidebar.discard" : "mobileNotebook.discardChanges"), () =>
          Alert.alert(t(single ? "mobileSidebar.discard" : "mobileNotebook.discardChanges"), discardMessage(entry, title, t), [
            { text: t("common.cancel"), style: "cancel" },
            {
              text: t(single ? "mobileSidebar.discard" : "mobileNotebook.discardChanges"),
              style: "destructive",
              onPress: () => void onDiscard(entry).catch(() => undefined),
            },
          ]),
        )}
      </View>
    );
  });
}
