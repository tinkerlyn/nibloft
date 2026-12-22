import { useEffect, useState, type ReactNode } from "react";
import { Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import type { AccountIdentity } from "../../connection/types";
import type { Translate } from "../../sidebar/model";
import { replicaStorage } from "../../storage/expo";
import type { Replica } from "../../storage";
import { describeMarkRefusal, discardRefusedMark, readRefusedMarks, type MarkRefusal } from "./failures";

/** Refused text marks of the account, read again whenever File commands change (a refusal, a discard). */
export function useRefusedMarks(identity: AccountIdentity) {
  const [state, setState] = useState<{ replica?: Replica; marks: MarkRefusal[] }>({ marks: [] });
  useEffect(() => {
    setState({ marks: [] });
    let current = true;
    let detach: (() => void) | undefined;
    void replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId }).then(
      (replica) => {
        if (!current) return;
        let version = 0;
        const refresh = () => {
          const mine = ++version;
          void readRefusedMarks(replica).then(
            (marks) => {
              if (current && mine === version) setState({ replica, marks });
            },
            () => undefined,
          );
        };
        detach = replica.subscribe(({ changes }) => {
          if (changes.some(({ table }) => table === "file_ink_commands" || table === "ink_recovery" || table === "ink_access")) refresh();
        });
        refresh();
      },
      () => undefined,
    );
    return () => {
      current = false;
      detach?.();
    };
  }, [identity.issuer, identity.instanceId, identity.userId]);
  return state;
}

/**
 * Changes not sent: each refused highlight, underline or strike-through with what was asked, the file and page, the
 * quoted text shortened, why, and Discard. Discarding drops only this iPad's refused commands of that mark.
 */
export function MarkRefusals({
  refused,
  title,
  t,
  button,
  style,
  titleStyle,
  textStyle,
  failed,
}: {
  refused: { replica?: Replica; marks: MarkRefusal[] };
  title: (pageId: string) => string | undefined;
  t: Translate;
  button: (label: string, press: () => void, disabled?: boolean) => ReactNode;
  style: StyleProp<ViewStyle>;
  titleStyle: StyleProp<TextStyle>;
  textStyle: StyleProp<TextStyle>;
  failed: (error: unknown) => void;
}) {
  const { replica, marks } = refused;
  return (
    <>
      {marks.map((mark) => {
        const lines = describeMarkRefusal(mark, title(mark.pageId), t);
        return (
          <View key={`${mark.pageId}:${mark.annotationId}`} style={style}>
            <Text style={titleStyle}>{lines.title}</Text>
            <Text selectable style={textStyle}>
              {lines.quote}
            </Text>
            <Text style={textStyle}>{lines.where}</Text>
            <Text style={textStyle}>{lines.message}</Text>
            {button(t("reader.discardUnsaved", { count: 1 }), () => void (replica && discardRefusedMark(replica, mark).catch(failed)), !replica)}
          </View>
        );
      })}
    </>
  );
}
