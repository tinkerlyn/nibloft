import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Share, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useNavigation } from "@react-navigation/native";
import { uuid } from "expo";
import { studyInk } from "../../modules/study-ink";
import { STUDY_COLORS, studyColor, type StudyColor } from "../design/tokens";
import { fixtureInk, samplePages, seedUpdate } from "./samples";
import { InkPrototypeStore, timingSummary, type InkCommit, type InkTarget, type InkTiming, type InkUpdate } from "./store";
import { PDFInkView, SurfaceInkView, type StudyTool } from "./views";

const targets = { pdf: "PDF", sheet: "Notebook", board: "Whiteboard" } as const;
const modes = { pen: "Pen", highlighter: "Highlighter", eraser: "Stroke eraser", pixelEraser: "Pixel eraser" } as const;
const targetKeys: InkTarget[] = ["pdf", "sheet", "board"];
const sampleCount = 24;

export function InkPrototypeScreen() {
  const navigation = useNavigation();
  return <InkPrototype onBack={() => navigation.goBack()} />;
}

export function InkPrototypeCheckScreen() {
  return <InkPrototype scripted />;
}

export function InkPrototype({ scripted = false, onBack }: { scripted?: boolean; onBack?: () => void }) {
  const [store] = useState(() => {
    const first = new InkPrototypeStore();
    for (const kind of targetKeys) first.append(kind, seedUpdate(kind), "remote");
    return first;
  });
  const [target, setTarget] = useState<InkTarget>("pdf");
  const [page, setPage] = useState(scripted ? 1 : 0);
  const [mode, setMode] = useState<StudyTool["mode"]>("pen");
  const [color, setColor] = useState<StudyColor>("blue");
  const [wide, setWide] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [update, setUpdate] = useState(() => store.snapshot("pdf", uuid.v4()));
  const [scriptIndex, setScriptIndex] = useState<number | undefined>(scripted ? 0 : undefined);
  const [nativeChecks, setNativeChecks] = useState<unknown>();
  const [status, setStatus] = useState("");
  const [total, setTotal] = useState(0);
  const [timingText, setTimingText] = useState("");
  const timings = useRef<Record<InkTarget, InkTiming[]>>({ pdf: [], sheet: [], board: [] });
  const failure = useRef(false);
  const tool: StudyTool = {
    mode,
    color: mode === "highlighter" ? `${studyColor[color].mark}66` : studyColor[color].pen,
    annotationColor: color,
    width: mode === "highlighter" ? (wide ? 24 : 12) : mode === "pixelEraser" ? (wide ? 22 : 11) : wide ? 8 : 4,
  };

  useEffect(() => {
    if (!scripted) return;
    let active = true;
    studyInk.runNativeChecks().then(
      (checks) => {
        if (active) setNativeChecks(JSON.parse(checks) as unknown);
      },
      (error: unknown) => {
        if (!active) return;
        failure.current = true;
        const message = error instanceof Error ? error.message : String(error);
        setStatus(message);
        void studyInk.writeCheckResult(JSON.stringify({ error: message }));
      },
    );
    return () => {
      active = false;
    };
  }, [scripted]);

  function select(kind: InkTarget, runScript = false) {
    if (kind === target) return;
    setTarget(kind);
    setNavigating(false);
    setScriptIndex(runScript ? 0 : undefined);
    setUpdate(store.snapshot(kind, uuid.v4()));
  }

  function notifyError(message: string) {
    setStatus(message);
    if (scripted && !failure.current) {
      failure.current = true;
      void studyInk.writeCheckResult(JSON.stringify({ error: message, surface: target }));
    }
  }

  function onCommit(commit: InkCommit) {
    try {
      if (!store.append(target, commit, "gesture")) return;
    } catch (error) {
      setUpdate(store.snapshot(target, uuid.v4()));
      throw error;
    }
    const jsMs = studyInk.clockMs() - commit.endedAtMs;
    setTotal((n) => n + 1);
    void studyInk.persistProbe(JSON.stringify(commit)).then(
      () => {
        if (failure.current) return;
        const samples = timings.current[target];
        samples.push({ jsMs, persistenceMs: studyInk.clockMs() - commit.endedAtMs });
        const report = timingSummary(samples);
        setTimingText(
          `${targets[target]} · ${report.count} gestures · JS ${format(report.js.p50)} / ${format(report.js.p95)} · disk ${format(report.persistence.p50)} / ${format(report.persistence.p95)}`,
        );
        if (!scripted || !commit.scripted) return;
        if (samples.length < sampleCount) {
          setScriptIndex(samples.length);
          return;
        }
        const next = targetKeys[targetKeys.indexOf(target) + 1];
        if (next) select(next, true);
        else {
          const summary = Object.fromEntries(targetKeys.map((kind) => [kind, timingSummary(timings.current[kind])]));
          void studyInk.writeCheckResult(JSON.stringify({ native: nativeChecks, timings: summary }));
          setStatus("Scripted checks finished");
        }
      },
      (error: unknown) => notifyError(error instanceof Error ? error.message : String(error)),
    );
  }

  function remote(next: InkUpdate) {
    if (store.append(target, next, "remote")) setUpdate(next);
  }

  const props = {
    style: styles.canvas,
    tool,
    update,
    navigating,
    scriptIndex,
    onGestureCommit: onCommit,
    onError: notifyError,
  };
  const running = scripted && nativeChecks === undefined && !status;

  return (
    <SafeAreaView style={styles.page}>
      <View style={styles.header}>
        <View style={styles.row}>
          {onBack ? <Control onPress={onBack}>Back</Control> : null}
          <Text style={styles.title} accessibilityRole="header">
            Ink prototype
          </Text>
        </View>
        <View style={styles.row}>
          {targetKeys.map((kind) => (
            <Control key={kind} active={target === kind} onPress={() => select(kind)}>
              {targets[kind]}
            </Control>
          ))}
        </View>
      </View>
      <View style={styles.row}>
        {(Object.keys(modes) as StudyTool["mode"][]).map((name) => (
          <Control
            key={name}
            active={!navigating && mode === name}
            onPress={() => {
              setNavigating(false);
              setMode(name);
            }}
          >
            {modes[name]}
          </Control>
        ))}
        <Control active={wide} onPress={() => setWide(!wide)}>
          Wide
        </Control>
        {target !== "sheet" && (
          <Control active={navigating} onPress={() => setNavigating(!navigating)}>
            Pan and zoom
          </Control>
        )}
      </View>
      <View style={styles.row}>
        {STUDY_COLORS.map((value) => (
          <Control key={value} active={color === value} onPress={() => setColor(value)} tint={studyColor[value].mark}>
            {studyColor[value].label}
          </Control>
        ))}
        {target === "pdf" &&
          samplePages.map((name, index) => (
            <Control key={name} active={page === index} onPress={() => setPage(index)}>
              {name}
            </Control>
          ))}
      </View>
      <View style={styles.frame}>
        {running ? (
          <Text style={styles.status}>Running native checks…</Text>
        ) : target === "pdf" ? (
          <PDFInkView key={`pdf-${epoch}`} {...props} page={page} />
        ) : (
          <SurfaceInkView key={`${target}-${epoch}`} {...props} board={target === "board"} />
        )}
      </View>
      <View style={styles.row}>
        <Control onPress={() => remote({ id: uuid.v4(), edits: [{ items: [fixtureInk(target, page, store.read(target).length % 7)] }] })}>
          Inject remote ink
        </Control>
        <Control onPress={() => remote({ id: uuid.v4(), clear: true, edits: [] })}>Clear ink</Control>
        <Control
          onPress={() => {
            const prior = store.undo(target, uuid.v4());
            if (prior) setUpdate(prior);
          }}
        >
          Undo
        </Control>
        <Control
          onPress={() => {
            setUpdate(store.snapshot(target, uuid.v4()));
            setEpoch(epoch + 1);
          }}
        >
          Reload canonical ink
        </Control>
        <Control
          onPress={() => {
            void Share.share({ message: JSON.stringify(store.read(target), null, 2) }).catch((error: unknown) => notifyError(String(error)));
          }}
        >
          Export
        </Control>
      </View>
      <Text style={styles.status}>
        {status || timingText || "Timings appear after a completed gesture. Values are p50 / p95."}
        {total ? ` · ${total} total` : ""}
      </Text>
    </SafeAreaView>
  );
}

function format(value: number | null): string {
  return value === null ? "–" : `${value.toFixed(1)} ms`;
}

function Control({ children, onPress, active, tint }: { children: ReactNode; onPress: () => void; active?: boolean; tint?: string }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: active }} onPress={onPress} style={[styles.control, active && styles.active]}>
      {tint && <View style={[styles.swatch, { backgroundColor: tint }]} />}
      <Text style={styles.controlText}>{children}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, paddingHorizontal: 16, paddingTop: 6, paddingBottom: 8, gap: 7, backgroundColor: "#f6f5f0" },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  title: { color: "#192334", fontSize: 24, fontWeight: "700" },
  frame: { flex: 1, minHeight: 140, overflow: "hidden", borderRadius: 10, borderColor: "#c9ced7", borderWidth: StyleSheet.hairlineWidth },
  canvas: { flex: 1 },
  control: {
    minHeight: 44,
    paddingHorizontal: 11,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: 6,
    borderRadius: 8,
    backgroundColor: "#ebeef3",
  },
  active: { backgroundColor: "#d2e3ff" },
  controlText: { color: "#24334d", fontSize: 14, fontWeight: "600" },
  swatch: { width: 10, height: 10, borderRadius: 5 },
  status: { color: "#465469", fontSize: 13, minHeight: 18 },
});
