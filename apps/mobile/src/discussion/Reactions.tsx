import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativePopoverAnchor, type PopoverConfiguration } from "../../modules/popover";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { PageAction } from "../design/PageAction";
import { colors, space, typography } from "../design/tokens";
import { COMMENT_REACTIONS, REACTION_SIGNS, type ReactionSign } from "../reuse/personal";
import { hasReacted, isSign, knownReactions, type Reply } from "./model";
import { useDiscussionType } from "./text";

type Reactions = NonNullable<Reply["reactions"]>;
export type GiveSign = (sign: ReactionSign, given: boolean) => void;
type Props = {
  comment: Reply;
  me: string;
  /** Absent for somebody who may only read: they see who gave which. */
  onReact?: GiveSign;
  open: boolean;
  onOpen: (open: boolean) => void;
};

const namesOf = ({ people }: Reactions[number]) => people.map(({ name }) => name).join(", ");

/**
 * The signs under a comment, with how many people gave each. A tap gives one too, or takes one's own back; holding one, or the
 * comment, or the button after them opens the twelve signs with who gave which.
 */
export function Reactions({ comment, me, onReact, open, onOpen }: Props) {
  const { scheme, t } = useAccountPresentation();
  const style = useDiscussionType(typography.cardMeta);
  const given = knownReactions(comment);
  const said = (reaction: Reactions[number]) => t("comments.reactedWith", { reaction: t(`comments.reaction.${reaction.sign}`), names: namesOf(reaction) });
  if (!given.length) return null;
  const chips = given.map((reaction) => {
    const { sign, people } = reaction;
    const mine = !!onReact && hasReacted(comment, sign, me);
    return (
      <Pressable
        key={sign}
        accessibilityRole="button"
        accessibilityLabel={said(reaction)}
        accessibilityState={onReact && { selected: mine }}
        accessibilityShowsLargeContentViewer
        accessibilityLargeContentTitle={said(reaction)}
        hitSlop={{ top: 6, bottom: 6 }}
        onPress={() => (onReact ? onReact(sign, !mine) : onOpen(true))}
        onLongPress={() => onOpen(true)}
        style={({ pressed }) => [
          styles.chip,
          { borderColor: (mine ? colors.tint : colors.separatorStrong)[scheme] },
          mine && { backgroundColor: colors.dropInside[scheme] },
          pressed && { backgroundColor: colors.fillPressed[scheme] },
        ]}
      >
        <Text allowFontScaling={false} style={[style, { color: (mine ? colors.tint : colors.labelPrimary)[scheme] }]}>
          {`${COMMENT_REACTIONS[sign]} ${people.length}`}
        </Text>
      </Pressable>
    );
  });
  return (
    <View accessibilityLabel={t("comments.reactions")} style={styles.chips}>
      {onReact ? (
        <>
          {chips}
          <AddReaction {...{ comment, me, onReact, open, onOpen }} />
        </>
      ) : (
        <SignsMenu {...{ comment, me, open, onOpen }} style={styles.chips}>
          {chips}
        </SignsMenu>
      )}
    </View>
  );
}

export function AddReaction(props: Props) {
  const { scheme, t } = useAccountPresentation();
  return (
    <SignsMenu {...props}>
      <PageAction scheme={scheme} label={t("comments.react")} symbol="face.smiling" onPress={() => props.onOpen(true)} />
    </SignsMenu>
  );
}

function SignsMenu({ comment, me, onReact, open, onOpen, children, style }: Props & { children: React.ReactNode; style?: object }) {
  const { scheme, t } = useAccountPresentation();
  const given = knownReactions(comment);
  const configuration: PopoverConfiguration = {
    scheme,
    title: t(onReact ? "comments.react" : "comments.reactions"),
    done: t("common.close"),
    kind: "signs",
    signs: {
      items: onReact
        ? REACTION_SIGNS.map((sign) => ({
            id: sign,
            sign: COMMENT_REACTIONS[sign],
            label: t(`comments.reaction.${sign}`),
            selected: hasReacted(comment, sign, me),
          }))
        : [],
      ...(given.length && {
        note: given.map((reaction) => `${COMMENT_REACTIONS[reaction.sign]} ${namesOf(reaction)}`).join("\n"),
        spokenNote: given
          .map((reaction) => t("comments.reactedWith", { reaction: t(`comments.reaction.${reaction.sign}`), names: namesOf(reaction) }))
          .join(". "),
      }),
    },
  };
  return (
    <NativePopoverAnchor
      open={open}
      configuration={open ? JSON.stringify(configuration) : undefined}
      onDismiss={() => onOpen(false)}
      onPopoverEvent={({ nativeEvent }) => {
        if (nativeEvent.type === "select" && isSign(nativeEvent.id)) onReact?.(nativeEvent.id, !hasReacted(comment, nativeEvent.id, me));
      }}
      style={style}
    >
      {children}
    </NativePopoverAnchor>
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] },
  chip: { minHeight: 32, paddingHorizontal: space[2], justifyContent: "center", borderWidth: 1, borderRadius: 16 },
});
