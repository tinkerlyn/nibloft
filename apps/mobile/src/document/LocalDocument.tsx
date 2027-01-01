import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Pressable, Text, TextInput, View } from "react-native";
import { copyShellText } from "../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { ConnectionError } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { colors, space } from "../design/tokens";
import { flushDocumentDrafts, openDocumentDrafts, wakeAccountSync } from "../sync/native";
import type { DocumentDrafts, Typing } from "./drafts";
import { DraftStore, PageStatus } from "./UnsentStatus";

/**
 * `waiting`: what shows while the draft waits for the page's body (the page loading, or why it cannot yet). `editor`: the
 * native editor takes this field's place once the draft retires, which it then may while nobody is in the field.
 */
export function LocalDocument({ pageId, children, waiting, editor = false }: { pageId: string; children: ReactNode; waiting?: ReactNode; editor?: boolean }) {
  const identity = useAccountPreferences().account?.identity;
  const [local, setLocal] = useState<{ store: DocumentDrafts; identity: typeof identity; pageId: string }>();
  const [opened, setOpened] = useState<{ store: DocumentDrafts; identity: typeof identity }>();
  useEffect(() => {
    if (!identity) return;
    let live = true;
    let stop: (() => void) | undefined;
    void openDocumentDrafts(identity).then(async (store) => {
      if (live) setOpened({ store, identity });
      /** Whether it is known if there is a draft to offer, or the page has closed. */
      const look = async () => {
        const authored = await store.authored(pageId);
        if (live && !authored && await store.locked(pageId)) return false;
        stop?.();
        if (live && authored) setLocal({ store, identity, pageId });
        return true;
      };
      if (await look() || !live) return;
      // Access is not known: a draft there is offered once it is, without opening the page again.
      stop = store.subscribe(pageId, () => { void look().catch(() => undefined); });
      await look();
    }).catch(() => undefined);
    return () => {
      live = false;
      stop?.();
    };
  }, [identity, pageId]);
  const drafted = !!identity && local?.identity === identity && local.pageId === pageId;
  return (
    <DraftStore.Provider value={identity && opened?.identity === identity ? opened.store : undefined}>
      {drafted
        ? <MountedDraft key={pageId} store={local.store} identity={identity} pageId={pageId} waiting={waiting} editor={editor}>{children}</MountedDraft>
        : children}
    </DraftStore.Provider>
  );
}

type Read = NonNullable<Awaited<ReturnType<DocumentDrafts["read"]>>>;
const editable = ({ base, issue }: Read) => !!base && (!issue || issue === "upgrade" || issue === "clock");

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
 * missing there, and text the server lost that this iPad gives back, as the editor's does. With the editor's rows among
 * it, the question is the editor's: the person's edits, which can be more than text.
 */
function discardMessage({ edits, server, missing }: Read, t: ReturnType<typeof useAccountPresentation>["t"]) {
  return [
    t(edits ? "mobileDocumentEditor.confirmDiscard" : "documentReader.confirmDiscard"),
    missing && t("documentReader.confirmDiscardMissing"),
    server && t("mobileDocumentEditor.confirmDiscardServer"),
  ].filter(Boolean).join(" ");
}

function MountedDraft({ store, identity, pageId, children, waiting: forBody, editor }: {
  store: DocumentDrafts; identity: AccountIdentity; pageId: string; children: ReactNode; waiting?: ReactNode; editor: boolean;
}) {
  const { t, scheme } = useAccountPresentation();
  const [draft, setDraft] = useState<Read>();
  const [error, setError] = useState(false);
  const [started, setStarted] = useState(false);
  /** The draft has gone over to the native editor, which is about to take this field's place: it takes no more typing. */
  const [handedOver, setHandedOver] = useState(false);
  const focused = useRef(false);
  const live = useRef(false);
  const base = useRef<Uint8Array | undefined>(undefined);
  const task = useRef<Promise<void> | undefined>(undefined);
  const queued = useRef<string | undefined>(undefined);
  /** The last change typed while the page could be edited, until it is stored: `keep` stores it should a lock come first. */
  const proven = useRef<{ value: string; typing: Typing } | undefined>(undefined);
  /** Counts the times access came into question: a read that began before one shows and copies nothing. */
  const access = useRef(0);
  /** The text left the screen as access came into question. What was typed and not stored waits, to be shown and saved again. */
  const hidden = useRef(false);
  const refresh = useRef<(() => Promise<void>) | undefined>(undefined);

  useEffect(() => {
    live.current = true;
    let active = true;
    let revision = 0;
    let release: (() => Promise<unknown>) | undefined;
    let stop: (() => void) | undefined;
    const read = async (accessChanged = false) => {
      if (accessChanged) {
        access.current++;
        hidden.current = true;
        setDraft(undefined);
        // A change whose save failed before, for another reason, is not left to the open page either.
        if (proven.current) submit();
      }
      const current = ++revision;
      const value = await store.read(pageId);
      // A save under way reads again as it ends.
      if (!active || current !== revision || task.current) return;
      const over = !value && store.handedOver(pageId);
      setHandedOver(over);
      // The text stays as it is until the editor shows it.
      if (over) return;
      if (queued.current === undefined) {
        // With nothing to show the base stays, for a last event of the field (`onChangeText`).
        hidden.current = !value;
        if (value) base.current = value.base;
        setDraft(value);
        // Formatted text came for an empty field, which goes from the screen, and nobody is in it then: the draft may go
        // over to the editor.
        if (focused.current && value?.issue === "rich" && !value.text) {
          focused.current = false;
          return read();
        }
      } else if (hidden.current) {
        if (!value) return setDraft(undefined);
        // The text as typed, on the base it was typed on. Recovered text stands alone: the field also held the page's.
        setDraft(value.recovered ? { ...value, missing: true } : { ...value, text: queued.current, missing: undefined });
        if (!editable(value)) return;
        hidden.current = false;
        submit();
      }
    };
    void store.read(pageId).then(async (value) => {
      const locked = !value && await store.locked(pageId);
      if (!active) return;
      setStarted(true);
      base.current = value?.base;
      setDraft(value);
      if (value || locked) {
        // The native view cannot take a caret over: while someone is in the field, the page stays in it.
        release = store.retain(pageId, editor ? () => !focused.current && !task.current && queued.current === undefined : undefined);
        refresh.current = read;
        stop = store.subscribe(pageId, (accessChanged) => { void read(accessChanged).catch(() => undefined); });
        return read();
      }
    }).catch(() => undefined);
    return () => {
      live.current = false;
      active = false;
      stop?.();
      refresh.current = undefined;
      // The page closes: what is still to be stored is tried once more, before the draft is released.
      if (proven.current) submit();
      void Promise.resolve(task.current).finally(async () => {
        await release?.();
        void flushDocumentDrafts(identity)?.catch(() => undefined);
      }).catch(() => undefined);
    };
  }, [store, identity, pageId, editor]);

  /**
   * A save was refused for want of access. What was typed while the page could still be edited is stored under the lock
   * that came first, where it waits with the draft for access to be proven; a change typed later stays with the open
   * page, as the save's refusal leaves it. Returns whether something was stored.
   */
  async function keep() {
    const change = proven.current;
    const kept = change && await store.keepOvertaken(pageId, change.value, base.current, change.typing).catch(() => undefined);
    if (!kept) return false;
    base.current = kept;
    if (proven.current === change) proven.current = undefined;
    if (queued.current === change.value) queued.current = undefined;
    return true;
  }

  function submit() {
    if (task.current) return;
    const write = async () => {
      let retried = false;
      while (queued.current !== undefined) {
        const value = queued.current;
        const change = proven.current;
        queued.current = undefined;
        try {
          base.current = await store.save(pageId, value, base.current);
          if (proven.current === change) proven.current = undefined;
          retried = false;
        } catch (failure) {
          queued.current ??= value;
          if (failure instanceof ConnectionError && failure.code === "forbidden" && await keep()) continue;
          if (!retried) {
            // Keep the basis of the typed input. save() rebases its Yjs delta on
            // the current replica even when a snapshot changed during the write.
            const began = access.current;
            const current = await store.read(pageId).catch(() => undefined);
            // The field holds all that was typed, so nothing is missing from it.
            if (live.current && current?.issue && began === access.current && !hidden.current) {
              setDraft({ ...current, text: queued.current, missing: undefined });
            }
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
      // The save scheduled its request itself (`DocumentSender.edited`): a request after every pause used the minute's up.
      if (live.current) void refresh.current?.().catch(() => undefined);
    });
  }

  const secondary = { color: colors.labelSecondary[scheme] };
  if (!draft) return (
    <>
      {started && <Text dynamicTypeRamp="footnote" style={secondary}>{t("documentReader.notEditable")}</Text>}
      {children}
    </>
  );

  // The page's body is to be downloaded again: the page loading (or why it cannot yet), and the draft offered again,
  // whole and editable, once the body is back.
  if (draft.awaitingBody) return <>{forBody ?? children}</>;

  // A clock refusal is a wait: typing goes on, the edits are sent once the clocks agree, and Discard is not offered.
  const waiting = draft.issue === "clock";
  const recover = !!draft.issue && (draft.issue !== "rich" || !!draft.text || !!draft.missing);
  const lost = onlyServerText(draft);
  const action = (label: string, press: () => void) => (
    <Pressable accessibilityRole="button" onPress={press}>
      <Text style={{ color: colors.tint[scheme], paddingVertical: space[2] }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ gap: space[2] }}>
      <PageStatus pageId={pageId} store={store} explained={!!draft.issue || error} />
      {draft.issue === "rich" && <DraftStore.Provider value={undefined}>{children}</DraftStore.Provider>}
      {(draft.issue !== "rich" || !!draft.text) && !lost && <TextInput
        accessibilityLabel={t("documentReader.pageText")}
        placeholder={t("documentReader.pageText")}
        placeholderTextColor={colors.labelSecondary[scheme]}
        style={{ color: colors.labelPrimary[scheme], minHeight: 100, fontSize: 17, textAlignVertical: "top" }}
        value={draft.text}
        editable={editable(draft) && !handedOver}
        onFocus={() => { focused.current = true; }}
        onBlur={() => {
          focused.current = false;
          void refresh.current?.().catch(() => undefined);
        }}
        multiline
        scrollEnabled={false}
        maxLength={24_000}
        onChangeText={(value) => {
          queued.current = value;
          // Nothing for an event that comes after access did: the change before it is still the last one proven.
          const typing = store.typing(pageId);
          if (typing) proven.current = { value, typing };
          // The field's last event can arrive after its text left the screen.
          setDraft((shown) => shown && { ...shown, text: value });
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
        {!waiting && !!(queued.current ?? draft.text) && action(t("documentReader.copyDraft"), () => {
          const began = access.current;
          void store.read(pageId).then((value) => {
            if (live.current && value && !value.awaitingBody && began === access.current) {
              return copyShellText(hidden.current && value.recovered ? value.text : queued.current ?? value.text);
            }
          }).catch(() => setError(true));
        })}
        {!waiting && action(t("documentReader.discardDraft"), () => Alert.alert(t("documentReader.discardDraft"), discardMessage(draft, t), [
          { text: t("common.cancel"), style: "cancel" },
          { text: t("documentReader.discardDraft"), style: "destructive", onPress: () => {
            const typed = queued.current;
            queued.current = undefined;
            void Promise.resolve(task.current).then(() => store.discard(pageId))
              .then(() => {
                proven.current = undefined;
                if (live.current) setDraft(undefined);
              })
              .catch(() => {
                // Refused, as when access came into question under the open confirmation: nothing typed is lost.
                queued.current ??= typed;
                setError(true);
                if (proven.current) submit();
              });
          } },
        ]))}
      </View>}
      {/* Text a restore could not place, or typed while access had ended: the page itself is still there, below it. */}
      {draft.recovered && (draft.issue === "dependencies" || draft.issue === "ended") && <DraftStore.Provider value={undefined}>{children}</DraftStore.Provider>}
    </View>
  );
}
