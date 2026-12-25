import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, space, typography } from "../design/tokens";
import type { MessageKey } from "../reuse/i18n";
import type { DocumentDrafts } from "./drafts";
import { typeStyle } from "./read/Prose";
import type { UnsentStatus } from "./unsent";

type Store = Pick<DocumentDrafts, "watchUnsent">;

const messages: Record<UnsentStatus, MessageKey> = {
  waiting: "mobileDocumentEditor.unsent.waiting",
  offline: "mobileDocumentEditor.unsent.offline",
};

/**
 * The account's drafts, for the page `LocalDocument` draws below itself. Nothing where a message tells of the page's
 * edits already.
 */
export const DraftStore = createContext<Store | undefined>(undefined);

/**
 * The row above a page's text: that its edits are not sent yet, when they should have been, and who else is there
 * (`children`). It keeps its height while there is nothing to say, so that the text stays where it is. `explained`: a
 * banner or a message says what happens to the edits; the status leaves it to that one. VoiceOver hears the status once
 * as it appears and once as nothing is left to send.
 */
export function PageStatus({ pageId, store: own, explained = false, children }: { pageId: string; store?: Store; explained?: boolean; children?: ReactNode }) {
  const { t, scheme } = useAccountPresentation();
  const [status, setStatus] = useState<UnsentStatus>();
  const around = useContext(DraftStore);
  const store = own ?? around;
  const spoken = useRef(false);
  const sent = useRef(false);
  useEffect(() => {
    if (!store) return;
    const stop = store.watchUnsent(pageId, (next, done) => {
      sent.current = done;
      setStatus(next);
    });
    return () => {
      stop();
      spoken.current = false;
      sent.current = false;
      setStatus(undefined);
    };
  }, [store, pageId]);
  const shown = explained ? undefined : status;
  useEffect(() => {
    const say = (key: MessageKey) => AccessibilityInfo.announceForAccessibilityWithOptions(t(key), { queue: true });
    if (shown && !spoken.current) {
      spoken.current = true;
      say(messages[shown]);
    } else if (!status && spoken.current) {
      spoken.current = false;
      if (sent.current && !explained) say("mobileDocumentEditor.unsent.none");
    }
  }, [shown, status, explained, t]);
  return (
    <View style={styles.row}>
      <View style={styles.status}>
        {shown && (
          <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.labelSecondary[scheme] }]}>
            {t(messages[shown])}
          </Text>
        )}
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", columnGap: space[2], minHeight: 24 },
  status: { flex: 1 },
});
