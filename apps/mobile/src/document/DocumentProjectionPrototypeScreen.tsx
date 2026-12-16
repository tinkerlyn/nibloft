import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text } from "react-native";
import { useNavigation } from "@react-navigation/native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_FIELD } from "../reuse/document";
import { base64ToBytes } from "../reuse/surface";

// A heading, a paragraph and a future block in the same format as a synced Document.
const sampleUpdate =
  "AQoRAAcBB2RlZmF1bHQDB2hlYWRpbmcHABEABgQAEQESU2FtcGxlIGZpZWxkIG5vdGVzKAARAAVsZXZlbAF9AocRAAMJcGFyYWdyYXBoBwARFQYEABEWKFRoZSBmaXJzdCBwYWdlIG9mIHRoZSBub3RlYm9vayBpcyByZWFkeS6HERUDC2Z1dHVyZUJsb2NrBwARPwYEABFAGlRoaXMgY29udGVudCBpcyBwcm90ZWN0ZWQuAA==";

function projectSample() {
  const doc = new Y.Doc();
  const model = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD), undefined, { trailingParagraph: true });
  try {
    Y.applyUpdate(doc, base64ToBytes(sampleUpdate)!);
    return model.project().blocks;
  } finally {
    model.destroy();
    doc.destroy();
  }
}

export function useDocumentProjectionPrototype() {
  return __DEV__;
}

export function DocumentProjectionPrototypeScreen() {
  const navigation = useNavigation();
  const [blocks] = useState(projectSample);
  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Pressable accessibilityRole="button" onPress={() => navigation.goBack()}>
          <Text style={styles.back}>Back</Text>
        </Pressable>
        {blocks.map((block) => {
          if (block.kind === "opaque-block")
            return (
              <Text key={block.ref} style={styles.protected}>
                Protected block ({block.name})
              </Text>
            );
          if (block.kind !== "text-block") return null;
          return (
            <Text
              key={block.ref}
              accessibilityRole={block.name === "heading" ? "header" : "text"}
              style={block.name === "heading" ? styles.title : styles.prose}
            >
              {block.inline.map((part) => (part.kind === "text" ? part.text : part.kind === "hard-break" ? "\n" : "�")).join("")}
            </Text>
          );
        })}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f6f5f0" },
  content: { paddingVertical: 28, gap: 20 },
  back: { color: "#175cd3", fontSize: 17 },
  title: { color: "#22211e", fontSize: 28, fontWeight: "600" },
  prose: { color: "#22211e", fontSize: 18 },
  protected: { color: "#625950", fontSize: 16 },
});
