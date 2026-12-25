import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, ScrollView, StyleSheet, Text, useColorScheme, View } from "react-native";
import { useNavigation } from "@react-navigation/native";
import { SafeAreaView } from "react-native-safe-area-context";
import { documentInputModule } from "../../../modules/document-input";
import { documentInputCheckRequested, documentInputPrototypeEnabled } from "./prototypeGate";
import { colors, layout, radius, space, typography } from "../../design/tokens";
import { DocumentInput, type DocumentInputHandle } from "./DocumentInput";
import { runPrototypeCheck } from "./prototypeCheck";
import { PrototypeDocument, type ContentNode } from "./prototypeDocument";
import { sampleDocument } from "./sampleDocument";
import type { Delivery, InputEvent, Point } from "./protocol";

export function useDocumentInputPrototype() {
  return documentInputPrototypeEnabled();
}

export { documentInputCheckRequested, documentInputPrototypeEnabled };

/** An in-memory Document edited through the real model and controller; its deliveries go to the mounted view. */
function prototype(body: readonly ContentNode[], send: (delivery: Delivery) => void, key = 0) {
  const document = new PrototypeDocument(body, send);
  return { document, initial: document.controller.snapshot(), key };
}

export function DocumentInputPrototypeScreen() {
  const deliverRef = useRef<(message: Delivery) => Promise<void>>(async () => {});
  const send = useCallback((message: Delivery) => void deliverRef.current(message), []);
  const [current, setCurrent] = useState(() => prototype(sampleDocument, send));
  const { document, initial } = current;
  const documentRef = useRef(document);
  documentRef.current = document;
  const loaded = useRef<(() => void) | null>(null);
  const checkStarted = useRef(false);
  const [lines, setLines] = useState<string[]>([]);
  const [timing, setTiming] = useState<number>();
  const [showLog, setShowLog] = useState(false);
  const [remoteRunning, setRemoteRunning] = useState(false);
  const [status, setStatus] = useState<string>();
  const [readOnly, setReadOnly] = useState(false);
  const allEvents = useRef<InputEvent[]>([]);
  const allDeliveries = useRef<Delivery[]>([]);
  const lastDelivery = useRef<Promise<void>>(Promise.resolve());
  const nextRemote = useRef<(() => void) | null>(null);
  const input = useRef<DocumentInputHandle>(null);
  const currentPoint = useRef<Point | undefined>(undefined);
  const navigation = useNavigation();
  const theme = useColorScheme() === "dark" ? "dark" : "light";

  const log = useCallback((line: string) => setLines((prior) => [line, ...prior].slice(0, 40)), []);
  // The controller's ordered channel: acknowledgments, remote patches, snapshots and undo state, in the order sent.
  const deliver = useCallback(
    async (message: Delivery) => {
      if (documentInputCheckRequested()) allDeliveries.current.push(message);
      const patches =
        message.type === "remote"
          ? [message.patch]
          : message.type === "acks"
            ? message.acks.flatMap((ack) => (ack.status === "applied" && ack.patch ? [ack.patch] : []))
            : [];
      for (const patch of patches) log(`${message.type} · r${patch.base} → r${patch.revision} · ${patch.operations.map((op) => op.type).join(", ")}`);
      if (message.type === "acks") for (const ack of message.acks) if (ack.status === "refused") log(`#${ack.sequence} · ${ack.reason}`);
      const sent = input.current?.deliver(message) ?? Promise.resolve();
      lastDelivery.current = sent;
      await sent;
    },
    [log],
  );
  deliverRef.current = deliver;

  // A replaced or closed Document lets go of its controller and both peers.
  useEffect(() => () => document.destroy(), [document]);

  // Relative dates ("Today") may name another day once the app returns.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") document.controller.refreshLabels();
    });
    return () => subscription.remove();
  }, [document]);

  const onEvent = useCallback(
    (event: InputEvent) => {
      if (documentInputCheckRequested()) allEvents.current.push(event);
      switch (event.type) {
        case "edits": {
          const { revision, edits } = event;
          log(
            `#${edits[0]?.sequence}${edits.length > 1 ? `–${edits.at(-1)?.sequence}` : ""} · r${revision} · ${edits.map(({ edit }) => edit.type).join(", ")}`,
          );
          const next = nextRemote.current;
          nextRemote.current = null;
          next?.();
          document.controller.receive(event);
          break;
        }
        case "open":
          log(`Open · ${event.block}`);
          setStatus(`Open ${event.block}`);
          break;
        case "openLink":
          log(`Open link · ${event.href}`);
          setStatus(`Open link ${event.href}`);
          break;
        case "scroll":
          log(`Scroll · ${Math.round(event.offset)}`);
          break;
        case "selection":
          currentPoint.current = event.selectionIntent.selection.from;
          break;
        case "composition":
          log(`IME · ${event.event.phase} · ${event.event.markedLength} UTF-16 units`);
          break;
        case "refused":
          setStatus(event.reason === "protected" ? "This content is protected. Edit it on the web." : `Edit declined · ${event.reason}`);
          log(`Native · ${event.reason}`);
          break;
        case "copy":
          document.controller.receive(event);
          break;
        case "resync":
          log("Projection refreshed");
          document.controller.receive(event);
          break;
        case "timing":
          setTiming(event.milliseconds);
          setStatus(undefined);
          break;
      }
    },
    [document, log],
  );

  // A collaborator's edit: the second peer edits its copy, and its Yjs update reaches this Document.
  const inject = useCallback(
    (where: "before" | "inside" | "after") => {
      if (!document.scriptedRemote(currentPoint.current, where)) log("Remote edit found no editable block");
    },
    [document, log],
  );

  useEffect(() => {
    if (!remoteRunning) return;
    let tick = 0;
    const timer = setInterval(() => inject((["before", "inside", "after"] as const)[tick++ % 3]), 2200);
    return () => clearInterval(timer);
  }, [inject, remoteRunning]);

  // A new Document mounts a new view with its own snapshot; the check waits for it.
  useEffect(() => {
    loaded.current?.();
    loaded.current = null;
  }, [current]);

  useEffect(() => {
    if (!documentInputCheckRequested() || checkStarted.current) return;
    const frame = requestAnimationFrame(() => {
      if (checkStarted.current) return;
      checkStarted.current = true;
      void runPrototypeCheck({
        input: () => {
          if (!input.current) throw new Error("The Document input is not mounted");
          return input.current;
        },
        model: () => documentRef.current,
        delivered: () => lastDelivery.current,
        events: allEvents.current,
        deliveries: allDeliveries.current,
        onNextEdit: (next) => {
          nextRemote.current = next;
        },
        setReadOnly: async (value) => {
          documentRef.current.readOnly = value;
          setReadOnly(value);
          await new Promise((resolve) => setTimeout(resolve, 100));
        },
        load: (body) =>
          new Promise<void>((resolve) => {
            loaded.current = resolve;
            setReadOnly(false);
            setCurrent((prior) => prototype(body, send, prior.key + 1));
          }),
      }).then(
        (result) => documentInputModule.writeCheckResult(JSON.stringify(result)),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          setStatus(message);
          return documentInputModule.writeCheckResult(JSON.stringify({ error: message, events: allEvents.current.slice(-30) }));
        },
      );
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const control = (label: string, press: () => void, accessibilityLabel?: string) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={press}
      style={({ pressed }) => [styles.control, { backgroundColor: (pressed ? colors.fillPressed : colors.fillSecondary)[theme] }]}
    >
      <Text style={{ color: colors.labelPrimary[theme], fontSize: typography.contentBody.size }}>{label}</Text>
    </Pressable>
  );

  return (
    <SafeAreaView style={[styles.page, { backgroundColor: colors.background[theme] }]}>
      <View style={styles.column}>
        <View style={styles.toolbar}>
          {control("‹ Home", () => navigation.goBack(), "Back to Home")}
          <Text accessibilityRole="header" style={[styles.title, { color: colors.labelPrimary[theme] }]}>
            Document input prototype
          </Text>
          {control(showLog ? "Hide log" : "Show log", () => setShowLog(!showLog))}
        </View>
        <View style={styles.toolbar}>
          {control("Before block", () => inject("before"), "Inject remote edit before the caret’s block")}
          {control("Inside block", () => inject("inside"), "Inject remote edit inside the caret’s block")}
          {control("After block", () => inject("after"), "Inject remote edit after the caret’s block")}
          {control(remoteRunning ? "Stop remote edits" : "Auto remote edits", () => setRemoteRunning(!remoteRunning))}
          {control("B", () => void input.current?.command("bold"), "Toggle bold on selection")}
          {control("I", () => void input.current?.command("italic"), "Toggle italic on selection")}
          {control("U", () => void input.current?.command("underline"), "Toggle underline on selection")}
          {control(readOnly ? "Editable" : "Read-only", () => {
            document.readOnly = !readOnly;
            setReadOnly(!readOnly);
          })}
        </View>
        <Text style={[styles.status, { color: colors.labelSecondary[theme] }]}>
          {status ?? (timing === undefined ? "Type to measure input to display." : `Last input to display · ${timing.toFixed(1)} ms`)}
        </Text>
        <DocumentInput key={current.key} ref={input} initial={initial} onEvent={onEvent} readOnly={readOnly} style={styles.editor} />
        {showLog && (
          <ScrollView style={[styles.log, { backgroundColor: colors.fillSecondary[theme] }]} keyboardShouldPersistTaps="always">
            {lines.length ? (
              lines.map((line, index) => (
                <Text key={index} style={{ color: colors.labelPrimary[theme] }}>
                  {line}
                </Text>
              ))
            ) : (
              <Text style={{ color: colors.labelSecondary[theme] }}>Edits and patches will appear here.</Text>
            )}
          </ScrollView>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  column: { ...layout.page, flex: 1 },
  toolbar: { alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: space[2], marginVertical: space[1] },
  title: { flex: 1, fontSize: typography.toolbarTitle.size, fontWeight: typography.toolbarTitle.weight },
  control: { alignItems: "center", justifyContent: "center", borderRadius: radius.control, minHeight: 44, paddingHorizontal: space[3] },
  status: { fontSize: typography.contentCode.size, marginVertical: space[1] },
  editor: { flex: 1 },
  log: { flexGrow: 0, maxHeight: 160, padding: space[3], marginVertical: space[2], borderRadius: radius.card },
});
