import { inkReviewPermission } from "../policy/pending";
import { storageRetryFailure } from "../policy/member-storage";
import { isStorageLimit, storedStorageLimitKey } from "../policy/storage-limit";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { accountKey, type AccountIdentity } from "../connection/types";
import type { MessageKey } from "../reuse/i18n";
import type { PageFrame } from "../sync/types";
import type { Replica } from "../storage";
import { replicaStorage } from "../storage/expo";
import { pageTitle, type Translate } from "../sidebar/model";
import { PAPER_KINDS, type PaperKind } from "./sync/sheets";
import { discardRefusedInk, discardSetAsideInk, readRefusedInk, type RefusedInk, type SetAsideInk } from "./sync/refused";
import { describeTextRefusal, discardRefusedText, mergeRefusedInk, readTextRefusals, shortText, type InkEntry, type TextEntry } from "./objects/refusals";

/**
 * Notebook and Whiteboard work this iPad could not send, for Changes not sent: gestures and sheet operations the
 * server refused (kept off the page, `state = 'failed'`) and those set aside because the page itself changed (a
 * restore, the trash, a lost share: `ink_recovery`). Each says what it was and why it was not sent, and can be
 * discarded. Nothing here is retried on its own; work a storage limit refused has Retry. Payloads are never read into
 * JavaScript: SQLite summarizes them, except a refused text's, which is listed once with what was typed
 * (./objects/refusals.ts) and can be added back as a copy.
 */

/** A listed entry, with Retry where the server refused the work only because its space had no storage left. */
export type ListedInk = InkEntry & { retry?: () => Promise<void> };

const storageRefused = (entry: InkEntry) => isStorageLimit("kind" in entry ? entry.reason : "sequence" in entry && !entry.detached ? entry.error : undefined);

/** Refused Notebook and Whiteboard work of the account, kept current. */
export function useRefusedInk(identity: AccountIdentity) {
  const retrying = useRef(new Set<string>());
  const [state, setState] = useState<{ replica?: Replica; entries: InkEntry[] }>({ entries: [] });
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
          void replica.readSnapshot(function* (tx) {
            const ink = yield* readRefusedInk(tx);
            const allowed = new Set<string>();
            for (const id of new Set(ink.map(({ pageId }) => pageId))) {
              if ((yield* inkReviewPermission(tx, replica, id))()) allowed.add(id);
            }
            return mergeRefusedInk(ink.filter(({ pageId }) => allowed.has(pageId)),
              allowed.size ? (yield* readTextRefusals(tx)).filter(({ pageId }) => allowed.has(pageId)) : []);
          }).then(
            (entries) => current && mine === version && setState({ replica, entries }),
            () => current && mine === version && setState({ replica, entries: [] }),
          );
        };
        detach = replica.subscribe(({ changes }) => {
          if (changes.some(({ table }) => table === "surface_ink_ops" || table === "ink_recovery" || table === "ink_access")) refresh();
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
  const entries = useMemo(
    () =>
      state.entries.map((entry): ListedInk => {
        if (!storageRefused(entry)) return entry;
        const { pageId } = entry;
        return {
          ...entry,
          // One Retry covers everything on the page the space had no room for, so more taps ask the server nothing.
          async retry() {
            const key = accountKey(identity) + "\n" + pageId;
            if (retrying.current.has(key)) return;
            retrying.current.add(key);
            try {
              await (await import("./sync/runtime")).retryInkStorage(identity, pageId);
            } finally {
              retrying.current.delete(key);
            }
          },
        };
      }),
    [identity, state.entries],
  );
  return {
    /** The entries Changes not sent lists, and counts: a text and its follow-ups are one, a page set aside is one. */
    entries,
    /** One refused operation, one text's refused operations, or all the work of a page set aside as a whole. */
    discard: (entry: InkEntry) =>
      !state.replica
        ? Promise.resolve()
        : "kind" in entry
          ? discardRefusedText(state.replica, entry)
          : "sequence" in entry
            ? discardRefusedInk(state.replica, entry.sequence, entry.pageId)
            : discardSetAsideInk(state.replica, entry.pageId),
    /**
     * Put a refused text back as a new text beside the current one, then drop its refused operations. Resolves false
     * when there is nowhere to put it. The ink runtime is loaded only now: the shell does not load it at start.
     */
    copy: async (entry: TextEntry) => {
      if (!state.replica) return false;
      const [{ addRefusedTextAsCopy }, { surfaceSync }] = await Promise.all([import("./objects/copy"), import("./sync/runtime")]);
      return addRefusedTextAsCopy(state.replica, await surfaceSync(identity, entry.pageId), entry);
    },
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
  if (!entry.detached && isStorageLimit(entry.error)) return t(storedStorageLimitKey(entry.error));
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
  onCopy,
  failed,
}: {
  entries: readonly ListedInk[];
  pages: ReadonlyMap<string, PageFrame>;
  t: Translate;
  button: (label: string, press: () => void) => ReactNode;
  style: StyleProp<ViewStyle>;
  titleStyle: StyleProp<TextStyle>;
  textStyle: StyleProp<TextStyle>;
  onDiscard(entry: InkEntry): Promise<unknown>;
  onCopy(entry: TextEntry): Promise<boolean>;
  failed(error: unknown): void;
}) {
  return entries.map((entry) => {
    const { retry } = entry;
    const retryButton = retry && button(t("surfaceSync.retry"), () => void retry().catch((error: unknown) => Alert.alert(t(storageRetryFailure(error)))));
    const page = pages.get(entry.pageId);
    const title = page ? pageTitle(page, t) : t("common.untitled");
    if ("kind" in entry) {
      const lines = describeTextRefusal(entry, title, t);
      return (
        <View key={`text:${entry.pageId}:${entry.itemId}`} style={style}>
          <Text style={titleStyle}>{title}</Text>
          <Text style={textStyle}>{lines.title}</Text>
          {!!entry.text && (
            <Text selectable style={textStyle}>
              {lines.quote}
            </Text>
          )}
          <Text style={textStyle}>{lines.message}</Text>
          {lines.copy &&
            button(t("ink.textAddCopy"), () =>
              void onCopy(entry).then(
                (added) => added || failed(new Error(t("ink.textCopyNowhere"))),
                failed,
              ),
            )}
          {retryButton}
          {button(t("mobileSidebar.discard"), () =>
            Alert.alert(lines.discardTitle, lines.discardMessage, [
              { text: t("common.cancel"), style: "cancel" },
              { text: t("mobileSidebar.discard"), style: "destructive", onPress: () => void onDiscard(entry).catch(failed) },
            ]),
          )}
        </View>
      );
    }
    const single = "sequence" in entry;
    return (
      <View key={single ? entry.sequence : "page:" + entry.pageId} style={style}>
        <Text style={titleStyle}>{title}</Text>
        <Text style={textStyle}>{single ? refusedLabel(entry, t) : t("mobileNotebook.setAside", { count: entry.count })}</Text>
        <Text style={textStyle}>{single ? refusedMessage(entry, t) : t("mobileNotebook.refusedDetached")}</Text>
        {!single &&
          entry.texts.map((text, index) => (
            // What was typed stays readable before the page's work is discarded.
            <Text key={index} selectable style={textStyle}>
              {`“${shortText(text)}”`}
            </Text>
          ))}
        {retryButton}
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
