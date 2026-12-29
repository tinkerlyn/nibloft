import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, StyleSheet, Text, View, type ViewStyle } from "react-native";
import { colors, layout, motion, radius, space, syncStatus, typography, type Scheme } from "./tokens";

export function Toast({ message, scheme, announce = true, expiresAt }: { message: string; scheme: Scheme; announce?: boolean; expiresAt?: number }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const remaining = expiresAt === undefined ? motion.toast : expiresAt - Date.now();
    if (remaining <= 0) return;
    setVisible(true);
    if (announce) AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
    const timer = setTimeout(() => setVisible(false), remaining);
    return () => clearTimeout(timer);
  }, [message, announce, expiresAt]);
  if (!visible) return null;
  return (
    <View pointerEvents="none" style={styles.toast}>
      <Text
        style={[
          styles.toastText,
          { color: colors.labelPrimary[scheme], backgroundColor: colors.fillSecondary[scheme], borderColor: colors.separatorStrong[scheme] },
        ]}
      >
        {message}
      </Text>
    </View>
  );
}

export function StatusPill({ children, scheme }: { children: string; scheme: Scheme }) {
  return <Text style={[styles.pill, { color: syncStatus.offline.label[scheme], backgroundColor: syncStatus.offline.background[scheme] }]}>{children}</Text>;
}

export function EmptyState({ glyph, title, message, scheme }: { glyph: ReactNode; title: string; message?: string; scheme: Scheme }) {
  return (
    <View style={styles.empty}>
      {glyph}
      <Text
        accessibilityRole="header"
        style={{ fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight, color: colors.labelPrimary[scheme], textAlign: "center" }}
      >
        {title}
      </Text>
      {message && <Text style={[styles.emptyMessage, { color: colors.labelSecondary[scheme] }]}>{message}</Text>}
    </View>
  );
}

export function Skeleton({ label, scheme, style }: { label: string; scheme: Scheme; style: ViewStyle }) {
  const opacity = useRef(new Animated.Value(1)).current;
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let light = true;
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.55, duration: motion.shimmer / 2, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: motion.shimmer / 2, useNativeDriver: true }),
      ]),
    );
    const reduce = (enabled: boolean) => {
      if (!light) return;
      if (enabled) {
        pulse.stop();
        opacity.setValue(1);
      } else pulse.start();
    };
    const timer = setTimeout(() => {
      setVisible(true);
      void AccessibilityInfo.isReduceMotionEnabled().then(reduce);
    }, motion.skeletonDelay);
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", reduce);
    return () => {
      light = false;
      clearTimeout(timer);
      sub.remove();
      pulse.stop();
    };
  }, [opacity]);
  return (
    <Animated.View
      accessible
      accessibilityLabel={label}
      accessibilityState={{ busy: true }}
      style={[style, { borderRadius: radius.control, opacity, backgroundColor: visible ? colors.skeleton[scheme] : undefined }]}
    />
  );
}

const styles = StyleSheet.create({
  toast: { position: "absolute", bottom: layout.toast.bottomInset, left: space[4], right: space[4], alignItems: "center" },
  toastText: {
    maxWidth: layout.toast.maxWidth,
    // A board's columns are as grey as this.
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.capsule,
    overflow: "hidden",
    padding: space[3],
    fontSize: typography.contentBody.size,
    textAlign: "center",
  },
  pill: {
    borderRadius: radius.capsule,
    overflow: "hidden",
    paddingHorizontal: space[2],
    paddingVertical: space[1],
    fontSize: typography.statusPill.size,
    fontWeight: typography.statusPill.weight,
  },
  empty: { alignItems: "center", gap: space[2], padding: space[5] },
  emptyMessage: { fontSize: typography.stateMessage.size, textAlign: "center", maxWidth: layout.emptyState.maxWidth },
});
