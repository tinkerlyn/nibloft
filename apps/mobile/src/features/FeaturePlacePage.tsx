import { Suspense } from "react";
import { Text } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, typography } from "../design/tokens";
import { DiscoveryText } from "../library/DiscoveryViews";
import { isOn, type Features } from "./context";
import type { FeaturePlace, PlaceProps } from "./places";

/** The page of a feature's place in a space. Where the feature is off, for whatever reason, there is nothing here. */
export function FeaturePlacePage({ place, spaceId, features, ...props }: Omit<PlaceProps, "space"> & { place: FeaturePlace; spaceId: string; features: Features }) {
  const { t, scheme } = useAccountPresentation();
  const space = features.spaces?.get(spaceId);
  // The copy is still being read: not a word about what is there.
  if (!features.spaces) return null;
  if (!space || !isOn(features, place.feature, spaceId)) return <DiscoveryText>{t("feature.unavailable")}</DiscoveryText>;
  return (
    <>
      <Text
        accessibilityRole="header"
        dynamicTypeRamp={typography.pageTitle.textStyle}
        style={{ fontSize: typography.pageTitle.size, fontWeight: typography.pageTitle.weight, color: colors.labelPrimary[scheme] }}
      >
        {t(place.title)}
      </Text>
      <Suspense fallback={null}>
        <place.part space={space} {...props} />
      </Suspense>
    </>
  );
}
