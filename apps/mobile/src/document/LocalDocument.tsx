import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Pressable, Text, TextInput, View } from "react-native";
import { copyShellText } from "../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors, space } from "../design/tokens";
import { flushDocumentDrafts, openDocumentDrafts, wakeAccountSync } from "../sync/native";
import type { DocumentDrafts } from "./drafts";

/** `waiting`: what shows while the draft waits for the page's body (the page loading, or why it cannot yet). */
export function LocalDocument({ pageId, children, waiting }: { pageId: string; children: ReactNode; waiting?: ReactNode }) {
  const identity = useAccountPreferences().account?.identity;
  const [local, setLocal] = useState<{ store: DocumentDrafts; identity: typeof identity; pageId: string }>();
  useEffect(() => {
    if (!identity) return;
    let live = true;
    void openDocumentDrafts(identity).then(async (store) => {
      if (await store.authored(pageId) && live) setLocal({ store, identity, pageId });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [identity, pageId]);
  if (!identity || local?.identity !== identity || local.pageId !== pageId) return children;
  return <MountedDraft key={pageId} store={local.store} identity={identity} pageId={pageId} waiting={waiting}>{children}</MountedDraft>;
}

type Read = NonNullable<Awaited<ReturnType<DocumentDrafts["read"]>>>;

/** Nothing the person typed is left to show, only text the server lost, which is not theirs: it is named, never shown. */
const onlyServerText = ({ server, text }: Read) => !!server && !text;

/**
 * Why the text is offered, as one text, which VoiceOver reads as one element. Edits whose place is gone are recovered as
 * the characters typed, and the message says so, as the editor's does (`RecoveredText`). A draft the server refused for
 * the same reason (not `recovered`) still has all its changes: its message leaves that out. When something the person
 * typed may not be in the text shown, the message ends by saying so.
 */
function message(read: Read, t: ReturnType<typeof useAccountPresentation>["t"]) {
  const { issue, recovered, missing } = read;
  return [
    t(`documentReader.draft.${issue!}`),
    onlyServerText(read) && t("documentReader.serverLostText"),
    recovered && issue === "dependencies" && t("mobileDocumentEditor.recoveredNote"),
    missing && t("documentReader.typedTextMissing"),
  ].filter(Boolean).join(" ");
}

/**
 * Discard's confirmation, which also names what it deletes that the text above does not show: typed text that may be
 * missing there, and text the server lost that this iPad gives back, as the editor's does. When there is only that text
 * to name (`onlyServerText`), the question is the editor's: changes of the person's that typed nothing (an image, a
 * deletion) go with it, which nothing here shows, and nothing brings any of it back.
 */
function discardMessage(read: Read, t: ReturnType<typeof useAccountPresentation>["t"]) {
  const { server, missing } = read;
  return [
    t(onlyServerText(read) ? "mobileDocumentEditor.confirmDiscard" : "documentReader.confirmDiscard"),
    missing && t("documentReader.confirmDiscardMissing"),
    server && t("mobileDocumentEditor.confirmDiscardServer"),
  ].filter(Boolean).join(" ");
}

function MountedDraft({ store, identity, pageId, children, waiting: forBody }: {
  store: DocumentDrafts; identity: AccountIdentity; pageId: string; children: ReactNode; waiting?: ReactNode;
}) {
  const { t, scheme } = useAccountPresentation();
  const [draft, setDraft] = useState<Read>();
  const [error, setError] = useState(false);
  const [started, setStarted] = useState(false);
  const live = useRef(false);
  const base = useRef<Uint8Array | undefined>(undefined);
  const task = useRef<Promise<void> | undefined>(undefined);
  const queued = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refresh = useRef<(() => Promise<void>) | undefined>(undefined);
  const flush = () => { void flushDocumentDrafts(identity)?.catch(() => undefined); };

  useEffect(() => {
    live.current = true;
    let active = true;
    let revision = 0;
    let release: (() => Promise<unknown>) | undefined;
    let stop: (() => void) | undefined;
    const read = async () => {
      const current = ++revision;
      const value = await store.read(pageId);
      if (!active || current !== revision) return;
      if (!task.current && queued.current === undefined) {
        base.current = value?.base;
        setDraft(value);
      }
    };
    void store.read(pageId).then((value) => {
      if (!active) return;
      setStarted(true);
      base.current = value?.base;
      setDraft(value);
      if (value) {
        release = store.retain(pageId);
        refresh.current = read;
        stop = store.subscribe(pageId, () => { void read().catch(() => undefined); });
        return read();
      }
    }).catch(() => undefined);
    return () => {
      live.current = false;
      active = false;
      stop?.();
      refresh.current = undefined;
      clearTimeout(timer.current);
      void Promise.resolve(task.current).finally(async () => {
        await release?.();
        void flushDocumentDrafts(identity)?.catch(() => undefined);
      }).catch(() => undefined);
    };
  }, [store, identity, pageId]);

  function submit() {
    if (task.current) return;
    clearTimeout(timer.current);
    const write = async () => {
      let retried = false;
      while (queued.current !== undefined) {
        const value = queued.current;
        queued.current = undefined;
        try {
          base.current = await store.save(pageId, value, base.current);
          retried = false;
        } catch {
          queued.current ??= value;
          if (!retried) {
            // Keep the basis of the typed input. save() rebases its Yjs delta on
            // the current replica even when a snapshot changed during the write.
            const current = await store.read(pageId).catch(() => undefined);
            // The field holds all that was typed, so nothing is missing from it.
            if (live.current && current?.issue) setDraft({ ...current, text: queued.current, missing: undefined });
            retried = true;
            continue;
          }
          if (live.current) setError(true);
          return;
        }
      }
      if (live.current) setError(false);
    };
    task.current = write().finally(() => {
      task.current = undefined;
      if (!live.current) return;
      timer.current = setTimeout(flush, 400);
      void refresh.current?.().catch(() => undefined);
    });
  }

  const secondary = { color: colors.labelSecondary[scheme] };
  if (!draft) return (
    <>
      {started && <Text dynamicTypeRamp="footnote" style={secondary}>{t("documentReader.continueOnWeb")}</Text>}
      {children}
    </>
  );

  // The page's body is to be downloaded again: the page loading (or why it cannot yet), and the draft offered again,
  // whole and editable, once the body is back.
  if (draft.awaitingBody) return <>{forBody ?? children}</>;

  // A clock refusal is a wait: typing goes on, the edits are sent once the clocks agree, and Discard is not offered.
  const waiting = draft.issue === "clock";
  const editable = !!draft.base && (!draft.issue || draft.issue === "upgrade" || waiting);
  const recover = !!draft.issue && (draft.issue !== "rich" || !!draft.text || !!draft.missing);
  const lost = onlyServerText(draft);
  const action = (label: string, press: () => void) => (
    <Pressable accessibilityRole="button" onPress={press}>
      <Text style={{ color: colors.tint[scheme], paddingVertical: space[2] }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ gap: space[2] }}>
      {draft.issue === "rich" && children}
      {(draft.issue !== "rich" || !!draft.text) && !lost && <TextInput
        accessibilityLabel={t("documentReader.pageText")}
        placeholder={t("documentReader.pageText")}
        placeholderTextColor={colors.labelSecondary[scheme]}
        style={{ color: colors.labelPrimary[scheme], minHeight: 100, fontSize: 17, textAlignVertical: "top" }}
        value={draft.text}
        editable={editable}
        multiline
        scrollEnabled={false}
        maxLength={24_000}
        onChangeText={(value) => {
          queued.current = value;
          setDraft({ ...draft, text: value });
          submit();
        }}
      />}
      {draft.issue && <Text style={secondary}>{message(draft, t)}</Text>}
      {error && <Text style={secondary}>{t("mobileSidebar.editFailed")}</Text>}
      {(recover || error) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[3] }}>
        {/* Text the server lost goes by itself once the page is back: no Retry. */}
        {draft.issue !== "rich" && !draft.recovered && !lost && action(t("mobileDiscussion.retry"), () => void store.retry(pageId).then(() => {
          wakeAccountSync(identity);
          if (queued.current !== undefined) submit();
          else void refresh.current?.();
        }).catch(() => setError(true)))}
        {/* Nothing to copy (a save that only moved lines records no typing, or none of it can be shown): no Copy. */}
        {!waiting && !!(queued.current ?? draft.text) && action(t("documentReader.copyDraft"), () => void copyShellText(queued.current ?? draft.text).catch(() => setError(true)))}
        {!waiting && action(t("documentReader.discardDraft"), () => Alert.alert(t("documentReader.discardDraft"), discardMessage(draft, t), [
          { text: t("common.cancel"), style: "cancel" },
          { text: t("documentReader.discardDraft"), style: "destructive", onPress: () => {
            queued.current = undefined;
            void Promise.resolve(task.current).then(() => store.discard(pageId))
              .then(() => { if (live.current) setDraft(undefined); })
              .catch(() => setError(true));
          } },
        ]))}
      </View>}
      {/* Text a restore could not place, or typed while access had ended: the page itself is still there, below it. */}
      {draft.recovered && (draft.issue === "dependencies" || draft.issue === "ended") && children}
    </View>
  );
}
