import { useEffect, useState } from "react";
import { Text } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { ReaderActions, usePageReader } from "../downloads/ReaderActions";
import { colors, typography } from "../design/tokens";
import type { SyncEngine } from "../sync";
import type { SearchLocator } from "./query";
import { fold, matchRanges } from "./text";

/** The shell can show a located passage before the full native Document reader is available. */
export function SearchPassage({ engine, locator }: { engine?: SyncEngine; locator: SearchLocator }) {
  const { scheme, t } = useAccountPresentation();
  const reader = usePageReader(locator.pageId);
  const [result, setResult] = useState<{ text?: string }>();
  useEffect(() => {
    let revision = 0;
    function refresh(invalidate?: "hide" | "reset" | ReadonlySet<string>) {
      const current = ++revision;
      if (invalidate === "hide" || invalidate === "reset" || invalidate?.has(locator.pageId)) setResult(undefined);
      void engine?.searchPassage(locator).then(
        (text) => {
          if (revision === current) setResult({ text });
        },
        () => {
          if (revision === current) setResult({});
        },
      );
    }
    const stop = engine?.subscribeSearch(refresh);
    refresh();
    return () => {
      revision++;
      stop?.();
    };
  }, [engine, locator]);

  if (!result?.text && reader.queue && reader.readiness.status !== "ready") return <ReaderActions reader={reader} />;
  if (!result) return null;
  const text = result.text;
  const ranges = text && locator.find ? matchRanges(text, [fold(locator.find)]) : [];
  let offset = 0;
  return (
    <Text selectable style={{ color: colors.labelPrimary[scheme], fontSize: typography.sidebarRow.size }}>
      {text
        ? ranges.map(({ from, to }) => {
            const prefix = text.slice(offset, from);
            offset = to;
            return (
              <Text key={from}>
                {prefix}
                <Text style={{ fontWeight: "700" }}>{text.slice(from, to)}</Text>
              </Text>
            );
          })
        : t("mobileSidebar.notAvailable")}
      {text?.slice(offset)}
    </Text>
  );
}
