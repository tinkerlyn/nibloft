import { useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, pageTypeGlyph, radius, space as spacing, typography } from "../../design/tokens";
import { useCustomIconImage } from "../../icons/images";
import { DiscoveryText } from "../../library/DiscoveryViews";
import type { PageFrame } from "../../sync/types";
import { OpenInBrowser } from "../OpenInBrowser";
import type { PlaceProps } from "../places";
import { trackerLists } from "./lists";

/** "Trackers" of a space: each with its databases, all from this iPad's copy. Setting one up is done in the browser. */
export function TrackersPlace({ identity, space, owner, pages, open }: PlaceProps) {
  const { t, scheme } = useAccountPresentation();
  const trackers = trackerLists(space, pages);
  return (
    <View style={styles.page}>
      {!trackers.length && <DiscoveryText>{t(owner ? "mobileFeatures.noTracker" : "trackerSetup.inviteOthers")}</DiscoveryText>}
      {trackers.map(({ id, title, databases }) => (
        <View key={id} style={[styles.tracker, { borderColor: colors.separator[scheme] }]}>
          <Text
            accessibilityRole="header"
            dynamicTypeRamp={typography.stateTitle.textStyle}
            style={[styles.title, { color: colors.labelPrimary[scheme] }]}
          >
            {title || t("trackers.items")}
          </Text>
          {databases.map(({ part, page }) => (
            <DatabaseLink key={part} page={page} main={part === "items"} open={() => open(page.id)} />
          ))}
          {!databases.length && <DiscoveryText>{t("mobileSidebar.notAvailable")}</DiscoveryText>}
        </View>
      ))}
      {owner && (
        <View>
          {trackers.length > 0 && <DiscoveryText>{t("mobileFeatures.trackersInBrowser")}</DiscoveryText>}
          <OpenInBrowser issuer={identity.issuer} path={`/workspace/${encodeURIComponent(space.id)}/trackers`} />
        </View>
      )}
    </View>
  );
}

function DatabaseLink({ page, main, open }: { page: PageFrame; main: boolean; open: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const [hovered, setHovered] = useState(false);
  const title = page.title.trim() || t("common.untitled");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={open}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => [
        styles.link,
        { backgroundColor: pressed ? colors.fillPressed[scheme] : hovered ? colors.fillHover[scheme] : undefined },
      ]}
    >
      <DatabaseIcon icon={page.icon} />
      <Text
        dynamicTypeRamp={typography.sidebarRow.textStyle}
        style={[styles.name, { color: colors.labelPrimary[scheme], fontWeight: main ? "600" : typography.sidebarRow.weight }]}
      >
        {title}
      </Text>
    </Pressable>
  );
}

function DatabaseIcon({ icon }: { icon: string | null }) {
  const { scheme } = useAccountPresentation();
  const image = useCustomIconImage(icon);
  const size = typography.sidebarRow.size;
  if (image) return <Image accessible={false} source={{ uri: image }} resizeMode="contain" style={{ width: size, height: size, borderRadius: size / 8 }} />;
  // Only an emoji is drawn as it is: what else a page may name as its icon isn't for this place.
  if (icon && !/[:/]/.test(icon))
    return (
      <Text accessible={false} numberOfLines={1} allowFontScaling={false} style={{ fontSize: size }}>
        {icon}
      </Text>
    );
  return <NativeShellSymbol name={pageTypeGlyph.database.sfSymbol} color={colors.labelTertiary[scheme]} style={{ width: size, height: size }} />;
}

const styles = StyleSheet.create({
  page: { gap: spacing[4] },
  tracker: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.control, padding: spacing[2], gap: spacing[1] },
  title: { fontSize: typography.stateTitle.size, fontWeight: "600", paddingHorizontal: spacing[2], paddingTop: spacing[1] },
  link: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: spacing[2], paddingHorizontal: spacing[2], borderRadius: radius.row },
  name: { flexShrink: 1, fontSize: typography.sidebarRow.size },
});
