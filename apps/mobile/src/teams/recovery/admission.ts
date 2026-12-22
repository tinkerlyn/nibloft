import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useRef } from "react";
import { studyInk } from "../../../modules/study-ink";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { ConnectionError } from "../../connection/errors";
import type { InkCommit } from "../../ink/store";
import { recoveryClient, recoveryUnavailable, type RecoveryScope } from "./client";
import { captureContext, freshStroke, type InkAdmission, type InkTarget } from "./journal";
import { onlineRecovery, openRecoveryReplica } from "./live";
import { isolatedSurfaceStroke } from "./stroke";
import { confirmTarget } from "./target";

type Prepared = { scope: RecoveryScope; session: string; clock: number; current: () => boolean };
const refreshMs = 30_000;

export function useInkRecoveryAdmission(identity: AccountIdentity, pageId: string, target: InkTarget | undefined, enabled: boolean) {
  const key = accountKey(identity);
  const targetKey = JSON.stringify(target);
  const prepared = useRef<Prepared | undefined>(undefined);

  useLayoutEffect(() => {
    if (!enabled || !target) return;
    let pending: AbortController | undefined;
    let retryAt = 0;
    let generation = 0;
    let stopReplica: (() => void) | undefined;
    const stop = () => {
      generation++;
      pending?.abort();
      prepared.current = undefined;
    };
    const online = onlineRecovery(identity, stop, () => pending?.abort());
    const lifetime = new AbortController();
    async function prepare() {
      if (pending || Date.now() < retryAt) return;
      try {
        online.check();
      } catch {
        return;
      }
      const attempt = new AbortController();
      pending = attempt;
      try {
        const replica = await openRecoveryReplica(identity);
        const initial = await replica.readSnapshot((tx) => captureContext(tx, replica, pageId, target!));
        if (!initial?.permitted()) return;
        stopReplica?.();
        stopReplica = replica.subscribe(({ changes }) => {
          if (
            changes.some(
              ({ table, key }) =>
                table === "sync_recovery" ||
                (table === "sync_catalog" && key === "reset") ||
                (table === "sync_frames" && (!key || key === "page:" + pageId || key === "space:" + initial.workspace)) ||
                ((table === "ink_access" || table === "ink_purge") && (!key || key === pageId)),
            )
          )
            stop();
        });
        const { request } = await connection.pinAccount(identity);
        const current = () => {
          online.check();
          if (lifetime.signal.aborted || replica.closeSignal.aborted || !initial.permitted()) throw recoveryUnavailable();
        };
        const api = recoveryClient(request, identity, attempt.signal, current);
        const session = await api.session();
        if (session !== initial.session) return;
        const scope = await api.scope(initial.workspace);
        await confirmTarget(api, pageId, initial.workspace, target!, randomUUID());
        const after = await replica.readSnapshot((tx) => captureContext(tx, replica, pageId, target!));
        current();
        if (attempt.signal.aborted || !after?.permitted() || after.workspace !== scope.workspaceId || after.session !== session) return;
        const verifiedAt = studyInk.clockMs();
        const previous = prepared.current;
        const clock = previous?.scope.scopeId === scope.scopeId && previous.session === session && previous.current() ? previous.clock : verifiedAt;
        const revision = generation;
        prepared.current = {
          scope,
          session,
          clock,
          current: () => {
            try {
              const connected = online.status();
              if (generation !== revision || lifetime.signal.aborted || replica.closeSignal.aborted || attempt.signal.aborted || !after.permitted())
                return false;
              return connected ? studyInk.clockMs() < verifiedAt + refreshMs * 2 : after.bounded;
            } catch {
              return false;
            }
          },
        };
      } catch (error) {
        if (attempt.signal.aborted) return;
        prepared.current = undefined;
        if (error instanceof ConnectionError) {
          const unavailable = [403, 404, 405].includes(error.details.status ?? 0);
          retryAt = Date.now() + (error.details.retryAfterMs ?? (unavailable ? 300_000 : refreshMs));
        }
      } finally {
        if (pending === attempt) pending = undefined;
      }
    }
    void prepare();
    const timer = setInterval(() => void prepare(), refreshMs);
    return () => {
      lifetime.abort();
      stop();
      stopReplica?.();
      online.close();
      clearInterval(timer);
    };
  }, [key, pageId, targetKey, enabled]);

  return (commit: InkCommit): InkAdmission | undefined => {
    const proof = prepared.current;
    if (!enabled || !target || !proof?.current()) return;
    try {
      const item = freshStroke(commit, proof.clock);
      if (
        !item ||
        (target.kind === "surface" ? !("payload" in item) || !isolatedSurfaceStroke(item.payload) : !("anchor" in item) || item.anchor.strokes.length !== 1)
      )
        return;
      return Object.freeze({ scope: proof.scope, session: proof.session, draftRef: randomUUID(), pageId, target, itemId: item.id, current: proof.current });
    } catch {
      // The stroke still journals normally when the optional binding cannot be established.
      return;
    }
  };
}
