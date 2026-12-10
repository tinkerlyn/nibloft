import { useEffect, useState } from "react";
import { Button, Text, TextInput, View, useColorScheme } from "react-native";
import { connection } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { colors, space } from "../design/tokens";
import type { SyncEngine } from "./engine";
import { openAccountSync } from "./native";
import type { PageFrame, RevisionObservation } from "./types";

export function SyncDebugPanel({ identity }: { identity: AccountIdentity }) {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const [engine, setEngine] = useState<SyncEngine>();
  const [pages, setPages] = useState<PageFrame[]>([]);
  const [title, setTitle] = useState("");
  const [selection, setSelection] = useState<RevisionObservation>();
  const [status, setStatus] = useState("Loading replica");
  const [failure, setFailure] = useState("");
  const text = { color: colors.labelPrimary[scheme] };

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void openAccountSync(identity)
      .then((opened) => {
        if (!active) return;
        setEngine(opened);
        const refresh = () => {
          void Promise.all([opened.readPageTree(), opened.readNotSent()])
            .then(([catalog, rejected]) => {
              if (!active) return;
              const nodes = [...catalog.spaces.flatMap(({ roots }) => roots), ...catalog.shared];
              const editable: PageFrame[] = [];
              while (nodes.length) {
                const node = nodes.shift()!;
                if (node.page.role === "full" || node.page.role === "editor") editable.push(node.page);
                nodes.unshift(...node.children);
              }
              setPages(editable);
              setStatus(opened.getSnapshot().phase + " · " + rejected.length + " to review");
            })
            .catch(() => {
              if (active) setStatus("Replica closed");
            });
        };
        unsubscribe = opened.subscribe(refresh);
        refresh();
      })
      .catch(() => {
        if (active) setStatus("Replica unavailable");
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [identity]);

  async function prepare(page: PageFrame) {
    if (!engine) return;
    try {
      setSelection(await engine.revisions(page.id));
      setTitle(page.title);
      setFailure("");
    } catch {
      setFailure("Could not load edit revisions");
    }
  }

  async function rename() {
    if (!engine || !selection) return;
    try {
      await engine.enqueue(
        {
          type: "page.rename",
          payload: { id: selection.target.id, title },
          base: { title: selection.target.fields.title!.revision },
          dependsOn: [],
        },
        {},
        selection,
      );
      setSelection(undefined);
      setFailure("");
      void engine.sync();
    } catch {
      setFailure("Could not queue the rename");
    }
  }

  return (
    <View style={{ gap: space[2], alignItems: "flex-start" }}>
      <Text style={text}>Offline sync · {status}</Text>
      {failure ? <Text style={text}>{failure}</Text> : null}
      <Button title="Sync now" disabled={!engine} onPress={() => void engine?.sync()} />
      {pages.slice(0, 5).map((page) => (
        <Button key={page.id} title={"Prepare rename · " + page.title} onPress={() => void prepare(page)} />
      ))}
      {selection && (
        <>
          <TextInput accessibilityLabel="New page title" value={title} onChangeText={setTitle} style={{ ...text, minWidth: 200 }} />
          <Button title="Queue rename" disabled={!title.trim()} onPress={() => void rename()} />
        </>
      )}
      <Button title="Sign out of this account" onPress={() => void connection.signOut(identity).catch(() => setFailure("Could not sign out"))} />
    </View>
  );
}
