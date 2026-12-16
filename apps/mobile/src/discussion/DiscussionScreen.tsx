import { useEffect, useState } from "react";
import { Button, FlatList, Modal, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { accountKey, type AccountIdentity } from "../connection/types";
import { colors, layoutClass, space } from "../design/tokens";
import { tIn } from "../reuse/i18n";
import { openAccountSync } from "../sync/native";
import type { PageNode } from "../sync/view";
import { DiscussionPanel } from "./DiscussionPanel";

type ScreenProps = { account: AccountIdentity; onClose: () => void };

export function DiscussionScreen(props: ScreenProps) {
  return <AccountDiscussionScreen key={accountKey(props.account)} {...props} />;
}

function AccountDiscussionScreen({ account, onClose }: ScreenProps) {
  const { scheme, locale } = useAccountPresentation();
  const { width } = useWindowDimensions();
  const [pages, setPages] = useState<{ id: string; title: string }[]>([]);
  const [page, selectPage] = useState<{ id: string; title: string }>();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let current = true;
    let unsubscribe: (() => void) | undefined;
    void openAccountSync(account)
      .then((engine) => {
        if (!current) return;
        const refresh = () => {
          void engine
            .readPageTree()
            .then(({ spaces, shared }) => {
              if (!current) return;
              const items: { id: string; title: string }[] = [];
              function visit(nodes: PageNode[]) {
                for (const { page, children } of nodes) {
                  if (page.kind !== "database") items.push({ id: page.id, title: page.title });
                  visit(children);
                }
              }
              visit([...spaces.flatMap(({ roots }) => roots), ...shared]);
              setReady(true);
              setPages(items);
            })
            .catch(() => {
              if (current) setReady(true);
            });
        };
        unsubscribe = engine.subscribe(refresh);
        refresh();
      })
      .catch(() => {
        if (current) setReady(true);
      });
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [account]);

  function back() {
    if (page) selectPage(undefined);
    else onClose();
  }

  return (
    <Modal visible animationType="none" presentationStyle={layoutClass(width) === "compact" ? "fullScreen" : "pageSheet"} onRequestClose={onClose}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.inspectorBackground[scheme] }}>
        <View style={{ alignItems: "flex-start", paddingHorizontal: space[2] }}>
          <Button title={tIn(locale, "common.back")} onPress={back} />
          {page && (
            <Text accessibilityRole="header" style={{ color: colors.labelPrimary[scheme], paddingHorizontal: space[2] }}>
              {page.title}
            </Text>
          )}
        </View>
        {page ? (
          <DiscussionPanel account={account} pageId={page.id} />
        ) : (
          <FlatList
            data={pages}
            keyExtractor={({ id }) => id}
            ListHeaderComponent={
              <Text accessibilityRole="header" style={{ color: colors.labelPrimary[scheme], margin: space[3] }}>
                {tIn(locale, "mobileDiscussion.selectPage")}
              </Text>
            }
            ListEmptyComponent={
              <Text style={{ color: colors.labelSecondary[scheme], margin: space[3] }}>
                {tIn(locale, ready ? "mobileDiscussion.noPages" : "mobileDiscussion.loading")}
              </Text>
            }
            renderItem={({ item }) => <Button title={item.title} onPress={() => selectPage(item)} />}
          />
        )}
      </SafeAreaView>
    </Modal>
  );
}
