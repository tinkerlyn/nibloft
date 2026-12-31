import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsInput, SettingsText } from "../../account/preferences/SettingsUI";
import { connection } from "../../connection/runtime";
import { ConnectionError } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { colors, radius, space } from "../../design/tokens";
import type { AddableWatcher } from "../../reuse/notices";
import type { SyncEngine } from "../../sync/engine";
import { Person } from "./Person";
import { addableOnServer, addOnServer } from "./wire";

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();
/** More are found by their name: the sheet scrolls as a whole. */
const SHOWN = 50;

type Props = { identity: AccountIdentity; engine: Pick<SyncEngine, "askWatching">; pageId: string; online: boolean };

/**
 * Adds others to those who watch a page, as `AddWatchers` in apps/web/src/notices. Whom one may add is the server's to say at
 * that moment, and it isn't kept here: so it needs a connection.
 */
export function AddWatchers(props: Props & { /** How many watch now: with another number the list is a different one. */ watching?: number }) {
  const { t } = useAccountPresentation();
  const [open, setOpen] = useState(false);
  if (!props.online) return <SettingsText kind="detail">{t("mobileWatch.addOffline")}</SettingsText>;
  return open ? <People {...props} /> : <SettingsButton fullWidth label={t("watch.add")} onPress={() => setOpen(true)} />;
}

function People({ identity, engine, pageId, watching }: Props & { watching?: number }) {
  const { t, scheme } = useAccountPresentation();
  const [people, setPeople] = useState<AddableWatcher[]>();
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  useEffect(() => {
    const asking = new AbortController();
    addableOnServer(connection, identity, pageId, asking.signal).then(
      (next) => {
        if (asking.signal.aborted) return;
        setPeople(next);
        setFailed(false);
      },
      () => {
        if (!asking.signal.aborted) setFailed(true);
      },
    );
    return () => asking.abort();
  }, [identity, pageId, watching, attempt]);

  async function add({ id, name }: AddableWatcher) {
    if (busy.current) return;
    busy.current = true;
    setNote("");
    try {
      await engine.askWatching(pageId, (page) => addOnServer(connection, identity, page, id), true);
      if (!live.current) return;
      setPeople((old) => old?.filter((one) => one.id !== id));
      setText("");
      const added = t("watch.added", { name });
      setNote(added);
      AccessibilityInfo.announceForAccessibility(added);
    } catch (error) {
      if (!live.current) return;
      const refused = error instanceof ConnectionError && (error.details.status === 400 || error.details.status === 404);
      const message = t(refused ? "error.notAddable" : "mobileWatch.addFailed");
      setNote(message);
      AccessibilityInfo.announceForAccessibility(message);
      // They may not be one of those who can be added any more.
      if (refused) setAttempt((count) => count + 1);
    } finally {
      busy.current = false;
    }
  }

  const wanted = plain(text.trim());
  const found = people?.filter(({ name }) => plain(name).includes(wanted)) ?? [];
  return (
    <View style={styles.box}>
      <SettingsText kind="header">{t("watch.add")}</SettingsText>
      {!!note && <SettingsText kind="detail">{note}</SettingsText>}
      {!people ? (
        failed ? (
          <>
            <SettingsText kind="detail">{t("mobileWatch.addFailed")}</SettingsText>
            <SettingsButton label={t("common.tryAgain")} onPress={() => setAttempt((count) => count + 1)} />
          </>
        ) : (
          <SettingsText kind="detail">{t("common.loading")}</SettingsText>
        )
      ) : !people.length ? (
        <SettingsText kind="detail">{t("watch.addNobody")}</SettingsText>
      ) : (
        <>
          <SettingsInput label={t("watch.findPerson")} value={text} onChangeText={setText} autoCorrect={false} autoCapitalize="none" clearButtonMode="while-editing" />
          {!found.length && <SettingsText kind="detail">{t("watch.addNoMatch")}</SettingsText>}
          <View>
            {found.slice(0, SHOWN).map((person) => (
              <Pressable
                key={person.id}
                accessibilityRole="button"
                accessibilityLabel={t("watch.addPerson", { name: person.name })}
                onPress={() => void add(person)}
                style={({ pressed }) => [styles.person, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
              >
                <Person name={person.name} />
              </Pressable>
            ))}
          </View>
          <SettingsText kind="detail">{t("watch.addHelp")}</SettingsText>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: space[2], paddingTop: space[2] },
  person: { borderRadius: radius.row },
});
