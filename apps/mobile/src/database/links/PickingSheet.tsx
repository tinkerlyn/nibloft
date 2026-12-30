import { useState, type ReactNode } from "react";
import { Modal, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSheetContent } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors } from "../../design/tokens";
import { Action, Heading, styles, type Choice, type OpenPicker } from "../view-config/controls";

/** A sheet whose fields open their choices over it. What is under them keeps what was typed. */
export function PickingSheet({
  heading,
  back,
  close,
  dismiss,
  tall = false,
  children,
}: {
  heading: string;
  /** To what the sheet showed before. Absent on the first of its screens, where there is only `close`. */
  back?: () => void;
  close: () => void;
  /** What leaves the first screen: "Close", or "Cancel" where nothing was done yet. */
  dismiss: "common.close" | "common.cancel";
  /** Opens at its full height, for a form whose button would be below the edge otherwise. */
  tall?: boolean;
  children: (open: OpenPicker) => ReactNode;
}) {
  const { t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [picker, setPicker] = useState<{ label: string; value: string; options: readonly Choice[]; change: (value: string) => void }>();
  const leave = () => {
    if (picker) setPicker(undefined);
    else (back ?? close)();
  };
  return (
    <Modal visible animationType="slide" presentationStyle="formSheet" onRequestClose={leave}>
      <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        <NativeSheetContent
          style={styles.sheet}
          prefersLargeDetent={tall || fontScale >= 1.6}
          acceptsSubmit={false}
          onSheetCommand={({ nativeEvent }) => nativeEvent.command !== "submit" && leave()}
          onAccessibilityEscape={leave}
        >
          <View style={styles.header}>
            <Action label={t(picker || back ? "common.back" : dismiss)} press={leave} />
            <Heading>{picker?.label ?? heading}</Heading>
          </View>
          {picker && (
            <ScrollView contentContainerStyle={styles.content}>
              {picker.options.map(({ id, label }) => (
                <Action
                  key={id}
                  label={label}
                  selected={id === picker.value}
                  press={() => {
                    setPicker(undefined);
                    picker.change(id);
                  }}
                />
              ))}
            </ScrollView>
          )}
          <View style={picker ? own.covered : styles.sheet} accessibilityElementsHidden={!!picker}>
            {children((label, value, options, change) => setPicker({ label, value, options, change }))}
          </View>
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}

const own = StyleSheet.create({ covered: { display: "none" } });
