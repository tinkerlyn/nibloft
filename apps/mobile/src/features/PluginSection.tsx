import { Suspense, useContext } from "react";
import { StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { SectionHeading } from "../database/PropertySections";
import { useSeen } from "../database/page/seen";
import { space } from "../design/tokens";
import { DiscoveryText } from "../library/DiscoveryViews";
import { BrowserHandoff } from "../plugins/fallback/BrowserHandoff";
import { plainPluginValue, pluginName } from "../plugins/registry";
import { usePluginCatalog } from "../plugins/usePluginCatalog";
import { FeaturesContext, isOn } from "./context";
import { featureOf, type PluginSection as Section, type SectionProps } from "./places";

type Props = {
  identity: AccountIdentity;
  section: Section;
  pageId: string;
  /** The space of the page, where this iPad knows it. */
  workspaceId?: string;
  folded: boolean;
  onFold: () => void;
  /** What is above it isn't there yet. */
  waits: boolean;
  online: boolean;
  onItems?: SectionProps["onItems"];
};

/** A section of an item's page that a feature or a plugin draws on the web (`PluginSections` there). */
export function PluginSection({ section, folded, onFold, waits, ...props }: Props) {
  const { t } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const feature = featureOf(section);
  const title = plainPluginValue(section.title) ?? (feature ? t(feature.title) : (pluginName(section.pluginId, plugins) ?? section.pluginId));
  return (
    <View style={styles.section}>
      <SectionHeading title={title} folded={folded} inspector={false} onPress={onFold} />
      {!folded &&
        (feature ? (
          <OfFeature key={props.pageId} section={section} title={title} waits={waits} {...props} />
        ) : (
          // The code of plugins is for the browser: this app never loads any.
          <>
            <DiscoveryText>{plainPluginValue(section.fallback) ?? t("mobilePlugins.blockOnWeb")}</DiscoveryText>
            <BrowserHandoff pageId={props.pageId} />
          </>
        ))}
    </View>
  );
}

/** Nothing is asked for before it is in sight. */
function OfFeature({ section, title, pageId, workspaceId, waits, identity, online, onItems }: Omit<Props, "folded" | "onFold"> & { title: string }) {
  const { t } = useAccountPresentation();
  const features = useContext(FeaturesContext);
  const { place, seen, onLayout } = useSeen(waits);
  const { feature, part: Part } = featureOf(section)!;
  const unavailable = plainPluginValue(section.fallback) ?? t("arrange.pluginOff", { name: title });
  const member = !!workspaceId && features.members.has(workspaceId);
  const known = !!features.spaces;
  return (
    <View ref={place} onLayout={onLayout} style={styles.place}>
      {known && member && !isOn(features, feature, workspaceId) ? (
        <DiscoveryText>{unavailable}</DiscoveryText>
      ) : (
        known &&
        seen && (
          <Suspense fallback={null}>
            <Part identity={identity} pageId={pageId} online={online} member={member} unavailable={unavailable} onItems={onItems} />
          </Suspense>
        )
      )}
    </View>
  );
}

const styles = StyleSheet.create({ section: { gap: space[1] }, place: { minHeight: 1 } });
