import { useMemo, type ReactNode } from "react";
import { Text, useWindowDimensions } from "react-native";
import { shellTextScales } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, typography, type TypeToken } from "../design/tokens";

/** The type of the discussion, already scaled to the text size of the iPad: use it with `allowFontScaling={false}`. */
export function useDiscussionType(token: TypeToken) {
  const { fontScale } = useWindowDimensions();
  const scales: Partial<Record<string, number>> = useMemo(() => shellTextScales(), [fontScale]);
  const scale = Math.min(scales[token.textStyle] ?? fontScale, token.maxScale ?? Infinity);
  return { fontSize: token.size * scale, lineHeight: token.lineHeight * scale, fontWeight: token.weight };
}

export function Caption({ children, strong, live }: { children: ReactNode; strong?: boolean; live?: boolean }) {
  const { scheme } = useAccountPresentation();
  const style = useDiscussionType(typography.cardMeta);
  return (
    <Text
      allowFontScaling={false}
      accessibilityLiveRegion={live ? "polite" : undefined}
      style={[style, { color: colors.labelSecondary[scheme] }, strong && { color: colors.labelPrimary[scheme], fontWeight: "600" }]}
    >
      {children}
    </Text>
  );
}
