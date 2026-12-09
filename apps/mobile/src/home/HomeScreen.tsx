import { StyleSheet, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export function HomeScreen() {
  return (
    <SafeAreaView style={styles.content}>
      <Text style={styles.title} accessibilityRole="header">
        Nibloft
      </Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  content: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#f6f5f0",
  },
  title: {
    color: "#22211e",
    fontSize: 28,
    fontWeight: "600",
  },
});
