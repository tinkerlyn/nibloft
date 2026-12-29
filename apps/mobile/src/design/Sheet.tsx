import type { ComponentRef, ReactNode, Ref } from "react";
import { Modal, ScrollView, StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSheetBar, NativeSheetContent } from "../../modules/shell";
import { colors, space, type Scheme } from "./tokens";

export type SheetProps = {
  scheme: Scheme;
  title: string;
  /** Cancel, Close or Back: the label VoiceOver reads (and the text of a Cancel button). */
  cancelLabel: string;
  onCancel(): void;
  /** `cancel`: a text button, leading (a sheet that edits). `close`: the system ✕ (a sheet that only shows). */
  leading?: "cancel" | "close" | "back";
  /** The trailing, bold action (Add, Save, Done). ⌘↩ triggers it too. */
  primary?: { label: string; onPress(): void; enabled?: boolean };
  /**
   * `mediumLarge`: a page sheet with a grabber and two detents; `large`: always full height; `form`: the form sheet's
   * own 640 × 560 on iPad.
   */
  detents?: "mediumLarge" | "large" | "form";
  /** Unsaved input: swiping down doesn't dismiss, so Cancel can ask first. */
  dirty?: boolean;
  /** Something in the content is being dragged: the sheet leaves the touch to it. */
  holdsStill?: boolean;
  /** Content scrolls (the default) or fills the sheet as is (a list that scrolls itself). */
  scroll?: boolean;
  contentStyle?: StyleProp<ViewStyle>;
  /** Grouped background, for a SettingsList inside the sheet. */
  grouped?: boolean;
  /** The content's ScrollView, to scroll a row into view. */
  scrollRef?: Ref<ComponentRef<typeof ScrollView>>;
  children: ReactNode;
};

/**
 * The one sheet chrome (components.md § Sheet): a UIKit navigation bar with Cancel leading, the title centred and the
 * primary action trailing, Escape and ⌘↩ as keyboard shortcuts, and system detents. Content is React Native.
 */
export function Sheet({
  scheme,
  title,
  cancelLabel,
  onCancel,
  leading = "cancel",
  primary,
  detents = "form",
  dirty = false,
  holdsStill = false,
  scroll = true,
  contentStyle,
  grouped = false,
  scrollRef,
  children,
}: SheetProps) {
  const { fontScale } = useWindowDimensions();
  const command = ({ nativeEvent }: { nativeEvent: { command: "close" | "submit" } }) => {
    if (nativeEvent.command === "close") onCancel();
    else if (primary && primary.enabled !== false) primary.onPress();
  };
  const background = (grouped ? colors.sidebarBackground : colors.background)[scheme];
  return (
    <Modal onRequestClose={onCancel} allowSwipeDismissal={!dirty} presentationStyle={detents === "form" ? "formSheet" : "pageSheet"} animationType="slide">
      <SafeAreaView edges={["bottom", "left", "right"]} style={[styles.fill, { backgroundColor: background }]}>
        <NativeSheetContent
          style={styles.fill}
          prefersLargeDetent={fontScale >= 1.8}
          detents={detents}
          modalInPresentation={dirty}
          holdsStill={holdsStill}
          acceptsSubmit={!!primary}
          onAccessibilityEscape={onCancel}
          onSheetCommand={command}
        >
          <NativeSheetBar
            style={styles.bar}
            title={title}
            cancel={cancelLabel}
            leading={leading}
            primary={primary?.label ?? ""}
            canSubmit={primary?.enabled !== false}
            onSheetCommand={command}
          />
          {scroll ? (
            <ScrollView
              ref={scrollRef}
              style={styles.fill}
              contentContainerStyle={[styles.content, contentStyle]}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              automaticallyAdjustKeyboardInsets
            >
              {children}
            </ScrollView>
          ) : (
            <View style={[styles.fill, contentStyle]}>{children}</View>
          )}
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}

/** Height of the sheet's navigation bar; content below starts here. */
export const sheetBarHeight = 56;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bar: { height: sheetBarHeight },
  content: { gap: space[3], padding: space[5] },
});
