import { useEffect, useMemo, useState } from "react";
import type { SyncEngine } from "../sync";
import type { Capture } from "./queue";
import { captureSender } from "./sender";

const empty: Capture[] = [];

export function useCaptures(engine: SyncEngine | undefined, operations: Parameters<typeof captureSender>[0], offline: boolean) {
  const sender = useMemo(() => captureSender(operations, engine && { send: engine.sendCapture }), [engine, operations]);
  const [current, setCurrent] = useState<{ engine: SyncEngine; captures: Capture[] }>();

  useEffect(() => {
    if (!engine) return;
    let version = 0;
    function refresh() {
      const reading = ++version;
      void engine!.capture.list().then(
        (captures) => {
          if (reading === version) setCurrent({ engine: engine!, captures });
        },
        () => {
          if (reading === version) setCurrent(undefined);
        },
      );
    }
    const unsubscribe = engine.subscribeNotSent(refresh);
    refresh();
    return () => {
      version++;
      unsubscribe();
    };
  }, [engine]);

  const captures = current?.engine === engine ? (current?.captures ?? empty) : empty;
  const first = captures.find(({ state }) => state !== "refused");
  const nextId = first?.clientId;
  const nextAt = first?.retryAt;
  useEffect(() => {
    if (!engine || !nextId || offline || !sender.supported) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    function send() {
      void engine!.capture.drain(sender).then(
        (retryAt) => {
          if (active && retryAt !== undefined) timer = setTimeout(send, Math.min(2_147_483_647, Math.max(0, retryAt - Date.now())));
        },
        () => undefined,
      );
    }
    if (nextAt && nextAt > Date.now()) timer = setTimeout(send, Math.min(2_147_483_647, nextAt - Date.now()));
    else send();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [engine, nextId, nextAt, offline, sender]);

  return { captures, supported: sender.supported };
}
