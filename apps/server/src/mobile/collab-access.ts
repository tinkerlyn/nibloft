import { IncomingMessage, MessageType, OutgoingMessage, type WebSocketLike } from "@hocuspocus/server";
import type { WebSocket } from "ws";
import { hashToken } from "../auth/tokens.js";
import type { Db } from "../db/index.js";
import { guestsAllowed } from "../guests.js";
import { guestPolicyJournalScope, guestWorkspaceAllowedSql } from "../guest-policy-sql.js";
import { inheritedTeamShareAllowedSql } from "../team-access-sql.js";
import { clientAddressBucket } from "../net.js";
import { deviceSessionError, deviceTerminalError, MOBILE_ACCESS_PREFIX } from "./sessions/store.js";

export const DEVICE_COLLAB_PATH = "/collab?device=1";
export const DEVICE_COLLAB_LIMITS = { session: 4, account: 12, server: 256, pending: 64, pendingPerAddress: 8 } as const;

const WINDOW_MS = 60_000;
const CREDENTIAL_RECHECK_MS = 5_000;
const ACCESS_RECHECK_MS = 30_000;
const AUTHENTICATION_MS = 10_000;
const CLOSE_GRACE_MS = 250;
const AWARENESS_BYTES = 4096;
const AUTH_FRAME_BYTES = 512;
const PRE_AUTH_PAYLOAD_BYTES = 4096;
const DEVICE_PAYLOAD_BYTES = AWARENESS_BYTES + AUTH_FRAME_BYTES;
const SYNC_VECTOR_BYTES = 4096;
const ADDRESS_LENGTH = 160;
const AUTH_TOKEN = 0;
const AUTH_DENIED = 1;
const SYNC_STEP_ONE = 0;
const TOKEN = /^(nm_at_[A-Za-z0-9_-]{43})\.([a-f0-9]{32})\.([a-f0-9]{32})$/;

export function isDeviceCollabToken(token: string) {
  return token.startsWith(MOBILE_ACCESS_PREFIX);
}

/** Match the first device selector by value. Additional query parameters are ignored. */
export function isDeviceCollabRequest(url: string) {
  const query = url.indexOf("?");
  return query !== -1 && new URLSearchParams(url.slice(query + 1)).get("device") === "1";
}

/** ws 8.x has no public per-connection maxPayload setter. Its receiver also bounds fragmented messages. */
export function limitPendingDevicePayload(socket: WebSocket) {
  const receiver = (socket as WebSocket & { _receiver: { _maxPayload: number } })._receiver;
  receiver._maxPayload = PRE_AUTH_PAYLOAD_BYTES;
  return () => (receiver._maxPayload = DEVICE_PAYLOAD_BYTES);
}

type DeviceTransport = WebSocketLike & Pick<WebSocket, "once" | "terminate">;

/** Give the peer time to receive the close code without waiting for ws's full close timeout. */
export function closeDeviceTransport(socket: DeviceTransport, code: number, reason: string) {
  const timer = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS).unref();
  socket.once("close", () => clearTimeout(timer));
  socket.close(code, reason);
}

function admissionBudget(limit: number) {
  const windows = new Map<string, { until: number; count: number }>();
  let nextSweep = 0;
  return (key: string) => {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [id, window] of windows) if (now >= window.until) windows.delete(id);
      nextSweep = now + WINDOW_MS;
    }
    let window = windows.get(key);
    if (!window || now >= window.until) windows.set(key, (window = { until: now + WINDOW_MS, count: 0 }));
    if (window.count >= limit) return false;
    window.count++;
    return true;
  };
}

function frameBudget(limit: number, windowMs: number) {
  let until = 0;
  let count = 0;
  return () => {
    const now = Date.now();
    if (now >= until) {
      until = now + windowMs;
      count = 0;
    }
    return ++count <= limit;
  };
}

function awarenessAllowed(bytes: Uint8Array, clientId: number) {
  if (bytes.byteLength > AWARENESS_BYTES) return false;
  const entry = new IncomingMessage(bytes);
  if (entry.readVarUint() !== 1 || entry.readVarUint() !== clientId) return false;
  if (!Number.isSafeInteger(entry.readVarUint())) return false;
  // Check syntax without logging parser errors or retaining the state.
  JSON.parse(entry.readVarString());
  return entry.decoder.pos === bytes.byteLength;
}

type Credential = {
  sessionId: string;
  userId: string;
  disabled: number;
  role: string;
  revokedAt: number | null;
  expiresAt: number;
  absoluteExpiresAt: number;
  accessExpiresAt: number;
};

type Admission = {
  userId: string;
  sessionId: string;
  pageId: string;
  incarnation: string;
  digest: string;
  awarenessId: number;
  expiresAt: number;
};

export interface DeviceCollabSocket {
  transport: WebSocketLike;
  end(reason: string, code?: number): void;
  connected(): Uint8Array | undefined;
  receives(bytes: Uint8Array): boolean;
  release(): void;
}

type Room = { device: DeviceCollabSocket; admission: Admission; setExpiry(deadline: number): void };

export function createMobileCollabAccess(db: Db) {
  const sessions = db.$client.prepare<[string], Credential>(`
    SELECT s.id AS sessionId, s.user_id AS userId, u.disabled, u.role, s.revoked_at AS revokedAt,
           s.expires_at AS expiresAt, s.absolute_expires_at AS absoluteExpiresAt, s.access_expires_at AS accessExpiresAt
    FROM mobile_device_sessions s JOIN users u ON u.id = s.user_id WHERE s.access_hash = ?
  `);
  const generation = db.$client.prepare<[], string>("SELECT incarnation FROM sync_instance WHERE id = 1").pluck();
  // This is the viewer threshold of getPageRole, using the same effective grant views and ancestor limit.
  // Prepared EXISTS queries avoid loading all grants or the page body on each permission pass.
  const readable = db.$client
    .prepare<{ pageId: string; userId: string; guest: number }, number>(
      `
    WITH RECURSIVE chain(id, parent_id, workspace_id, deleted_at, depth) AS (
      SELECT id, parent_id, workspace_id, deleted_at, 0 FROM pages WHERE id = @pageId
      UNION ALL
      SELECT p.id, p.parent_id, p.workspace_id, p.deleted_at, chain.depth + 1 FROM chain JOIN pages p ON p.id = chain.parent_id
      WHERE chain.depth < 1000
    )
    SELECT 1 FROM pages p WHERE p.id = @pageId AND p.kind IN ('page', 'row')
      AND (p.page_type IS NULL OR p.page_type = 'document')
      AND NOT EXISTS (SELECT 1 FROM chain WHERE deleted_at IS NOT NULL)
      AND ${guestWorkspaceAllowedSql("p.workspace_id")}
      AND (
        (NOT @guest AND EXISTS (SELECT 1 FROM effective_workspace_members WHERE workspace_id = p.workspace_id AND user_id = @userId))
        OR EXISTS (SELECT 1 FROM effective_page_permissions g JOIN chain c ON c.id = g.page_id WHERE g.user_id = @userId
          AND ${inheritedTeamShareAllowedSql("p.workspace_id", "c.workspace_id", "@userId", "g.local_only")})
      )
  `,
    )
    .pluck();
  const permitted = (pageId: string, userId: string, role: string) => !!readable.get({ pageId, userId, guest: Number(role === "guest") });
  const rooms = new Map<string, Room>();
  const accounts = new Map<string, Set<Admission>>();
  const pendingByAddress = new Map<string, number>();
  let pendingCount = 0;
  let changedSessions: Set<string> | undefined;
  const admitIp = admissionBudget(120);
  const admitSession = admissionBudget(24);
  const admitAccount = admissionBudget(60);
  const syncBudget = admissionBudget(12);

  function credential(digest: string, now: number, allowGuests: () => boolean) {
    const row = sessions.get(digest);
    if (!row) return { error: deviceTerminalError(db, digest, now)?.error ?? "bad_token" } as const;
    const error = deviceSessionError(row, now, () => !row.disabled && (row.role !== "guest" || allowGuests()));
    if (error) return { error } as const;
    return { row, deadline: Math.min(row.expiresAt, row.absoluteExpiresAt, row.accessExpiresAt) } as const;
  }

  function checks(permissions: boolean) {
    const now = Date.now();
    const incarnation = generation.get();
    const credentials = new Map<string, ReturnType<typeof credential>>();
    const grants = new Map<string, boolean>();
    let allowGuests: boolean | undefined;
    return ({ device, admission, setExpiry }: Room) => {
      const { digest, sessionId, userId, pageId } = admission;
      let found = credentials.get(digest);
      if (!found) credentials.set(digest, (found = credential(digest, now, () => (allowGuests ??= guestsAllowed(db)))));
      if (found.error) return device.end(found.error === "bad_token" ? "session_ended" : found.error);
      if (found.row.sessionId !== sessionId || found.row.userId !== userId) return device.end("session_ended");
      if (admission.incarnation !== incarnation) return device.end("mobile_generation_changed");
      if (permissions) {
        const key = `${userId}:${pageId}`;
        let granted = grants.get(key);
        if (granted === undefined) grants.set(key, (granted = permitted(pageId, userId, found.row.role)));
        if (!granted) return device.end("document_unavailable");
      }
      setExpiry(found.deadline);
    };
  }

  // The write connection publishes affected guest accounts in the policy transaction.
  // Recheck after it finishes so a rolled-back denial leaves rooms admitted.
  const changedGuestSessions = new Set<string>();
  db.$client.function("nibloft_guest_policy_changed", (userId: string) => {
    const admissions = accounts.get(userId);
    if (!admissions?.size) return;
    if (!changedGuestSessions.size) {
      queueMicrotask(() => {
        access.revalidate(true, changedGuestSessions);
        changedGuestSessions.clear();
      });
    }
    for (const { sessionId } of admissions) changedGuestSessions.add(sessionId);
  });
  db.$client.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS mobile_collab_guest_policy AFTER INSERT ON main.mobile_catalog_changes
    WHEN NEW.entity = 'user_grants' AND NEW.scope_id = '${guestPolicyJournalScope}'
    BEGIN SELECT nibloft_guest_policy_changed(NEW.entity_id); END;
  `);

  const access = {
    revalidate(permissions = true, sessionIds?: ReadonlySet<string>) {
      if (!rooms.size) return;
      try {
        const check = checks(permissions);
        for (const room of rooms.values()) if (!sessionIds || sessionIds.has(room.admission.sessionId)) check(room);
      } catch {
        for (const room of rooms.values()) room.device.end("revalidate");
      }
    },
    revalidateUser(userId: string) {
      const admissions = accounts.get(userId);
      if (admissions?.size) access.revalidate(true, new Set([...admissions].map(({ sessionId }) => sessionId)));
    },
    deviceSessionsChanged(ids: Iterable<string>) {
      if (!rooms.size) return;
      const pending = changedSessions ?? new Set<string>();
      for (const id of ids) pending.add(id);
      if (changedSessions || !pending.size) return;
      changedSessions = pending;
      // Store callers may still be inside a synchronous SQLite transaction.
      queueMicrotask(() => {
        changedSessions = undefined;
        access.revalidate(false, pending);
      });
    },
    closePages(pageIds: ReadonlySet<string>) {
      for (const { admission, device } of rooms.values()) if (pageIds.has(admission.pageId)) device.end("revalidate");
    },
    monitor() {
      const credentials = setInterval(() => access.revalidate(false), CREDENTIAL_RECHECK_MS).unref();
      const grants = setInterval(() => access.revalidate(), ACCESS_RECHECK_MS).unref();
      return () => {
        clearInterval(credentials);
        clearInterval(grants);
      };
    },
    open(socket: DeviceTransport, ip: string, authenticated = () => {}, authenticationTimeout = AUTHENTICATION_MS) {
      const bucket = clientAddressBucket(ip);
      if (!admitIp(bucket)) {
        closeDeviceTransport(socket, 4429, "retry_in_60");
        return;
      }
      const addressCount = pendingByAddress.get(bucket) ?? 0;
      if (pendingCount >= DEVICE_COLLAB_LIMITS.pending || addressCount >= DEVICE_COLLAB_LIMITS.pendingPerAddress) {
        closeDeviceTransport(socket, 4429, "pending_limit");
        return;
      }
      pendingCount++;
      pendingByAddress.set(bucket, addressCount + 1);
      let pending = true;
      let address: string | undefined;
      let room: Room | undefined;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      let initialSync: Uint8Array | undefined;
      let synced = false;
      let connected = false;
      let closing = false;
      const allowAwareness = frameBudget(20, 1000);
      const allowQuery = frameBudget(4, WINDOW_MS);
      const waitForAuthentication = Math.min(authenticationTimeout, AUTHENTICATION_MS);
      const authenticationDeadline = Date.now() + waitForAuthentication;
      const authenticationTimer = setTimeout(() => end("Connection Timeout", 4408), waitForAuthentication).unref();

      function releasePending() {
        if (!pending) return;
        pending = false;
        clearTimeout(authenticationTimer);
        pendingCount--;
        const remaining = pendingByAddress.get(bucket)! - 1;
        if (remaining) pendingByAddress.set(bucket, remaining);
        else pendingByAddress.delete(bucket);
      }

      function releaseRoom() {
        if (!room) return;
        const { admission } = room;
        room = undefined;
        const { userId, pageId, awarenessId } = admission;
        const account = accounts.get(userId)!;
        account.delete(admission);
        if (!account.size) accounts.delete(userId);
        rooms.delete(`${pageId}:${awarenessId}`);
      }

      function end(reason: string, code = 4000) {
        if (closing) return;
        closing = true;
        clearTimeout(expiryTimer);
        initialSync = undefined;
        releasePending();
        if (!connected) releaseRoom();
        closeDeviceTransport(socket, code, reason);
      }

      function recheck(permissions: boolean) {
        if (closing || !room) return;
        try {
          checks(permissions)(room);
        } catch {
          end("revalidate");
        }
      }

      function setExpiry(deadline: number) {
        if (closing) return;
        if (expiryTimer && room!.admission.expiresAt === deadline) return;
        clearTimeout(expiryTimer);
        room!.admission.expiresAt = deadline;
        expiryTimer = setTimeout(
          () => {
            expiryTimer = undefined;
            recheck(false);
          },
          Math.max(0, deadline - Date.now()),
        ).unref();
      }

      function active() {
        if (!room && !closing && Date.now() >= authenticationDeadline) end("Connection Timeout", 4408);
        if (room && !closing && Date.now() >= room.admission.expiresAt) recheck(false);
        return !closing;
      }

      function deny(key: string, reason: string) {
        socket.send(new OutgoingMessage(key).writePermissionDenied(reason).toUint8Array());
        end(reason, 4403);
        return false;
      }

      function authenticate(frame: IncomingMessage, key: string) {
        if (frame.readVarUint() !== AUTH_TOKEN) return deny(key, "bad_token");
        const parsed = TOKEN.exec(frame.readVarString());
        if (!parsed) return deny(key, "bad_token");
        if (frame.decoder.pos < frame.decoder.arr.byteLength) frame.readVarString(); // Optional provider version.
        if (frame.decoder.pos !== frame.decoder.arr.byteLength) return deny(key, "bad_token");
        const [, token, incarnation, nonce] = parsed;
        const digest = hashToken(token);
        const found = credential(digest, Date.now(), () => guestsAllowed(db));
        if (found.error) return deny(key, found.error);
        const { sessionId, userId } = found.row;
        const withinSession = admitSession(sessionId);
        const withinAccount = admitAccount(userId);
        if (!withinSession || !withinAccount) return deny(key, "retry_in_60");
        if (incarnation !== generation.get()) return deny(key, "mobile_generation_changed");
        const pageId = key.split("\0", 1)[0];
        if (!permitted(pageId, userId, found.row.role)) return deny(key, "document_unavailable");
        const awarenessId = 2 ** 32 + Number.parseInt(hashToken(`${token}:${nonce}`).slice(0, 12), 16);
        const reservation = `${pageId}:${awarenessId}`;
        if (rooms.has(reservation)) return deny(key, "awareness_id_in_use");
        const account = accounts.get(userId) ?? new Set<Admission>();
        if (account.size >= DEVICE_COLLAB_LIMITS.account || [...account].filter((r) => r.sessionId === sessionId).length >= DEVICE_COLLAB_LIMITS.session)
          return deny(key, "room_limit");
        if (rooms.size >= DEVICE_COLLAB_LIMITS.server) {
          end("server_busy", 4429);
          return false;
        }

        const admission = { userId, sessionId, pageId, incarnation, digest, awarenessId, expiresAt: found.deadline };
        address = key;
        room = { device, admission, setExpiry };
        account.add(admission);
        accounts.set(userId, account);
        rooms.set(reservation, room);
        releasePending();
        setExpiry(found.deadline);
        authenticated();
        return true;
      }

      const device: DeviceCollabSocket = {
        transport: {
          get readyState() {
            return socket.readyState;
          },
          send(data) {
            if (!active()) return;
            if (!connected && data instanceof Uint8Array) {
              // Hocuspocus sends current awareness before firing its connected hook.
              const message = new IncomingMessage(data);
              message.readVarString();
              const type = message.readVarUint();
              if (type === MessageType.Auth && message.readVarUint() === AUTH_DENIED) {
                deny(address!, "permission-denied");
                return;
              }
              if (type !== MessageType.Auth) {
                recheck(true);
                if (closing) return;
              }
            }
            socket.send(data);
          },
          close(code, reason) {
            end(reason ?? "", code);
          },
        },
        end,
        connected() {
          recheck(true);
          connected = !closing;
          const sync = initialSync;
          initialSync = undefined;
          return connected ? sync : undefined;
        },
        receives(bytes) {
          if (!active()) return false;
          if (!room && bytes.byteLength > AUTH_FRAME_BYTES) {
            end("bad_token", 4401);
            return false;
          }
          if (bytes.byteLength > DEVICE_PAYLOAD_BYTES) return false;
          let key: string | undefined;
          try {
            const frame = new IncomingMessage(bytes);
            key = frame.readVarString();
            const type = frame.readVarUint();
            if (!room) {
              if (type !== MessageType.Auth) return false;
              if (!key || key.length > ADDRESS_LENGTH) {
                end("bad_token", 4401);
                return false;
              }
              return authenticate(frame, key);
            }
            if (key !== address) return false;
            if (type === MessageType.CLOSE && frame.decoder.pos === bytes.byteLength) {
              end("provider_initiated", 1000);
              return false;
            }
            if (type === MessageType.Sync || type === MessageType.SyncReply) {
              if (synced || frame.readVarUint() !== SYNC_STEP_ONE || bytes.byteLength > SYNC_VECTOR_BYTES + AUTH_FRAME_BYTES) return false;
              if (frame.readVarUint8Array().byteLength > SYNC_VECTOR_BYTES || frame.decoder.pos !== bytes.byteLength) return false;
              if (!syncBudget(room.admission.sessionId)) {
                end("retry_in_60", 4429);
                return false;
              }
              synced = true;
              if (!connected) initialSync = bytes;
              return connected;
            }
            if (!connected) return false;
            if (type === MessageType.QueryAwareness) return frame.decoder.pos === bytes.byteLength && allowQuery();
            if (type !== MessageType.Awareness || !allowAwareness()) return false;
            return awarenessAllowed(frame.readVarUint8Array(), room.admission.awarenessId) && frame.decoder.pos === bytes.byteLength;
          } catch {
            if (!room && key && key.length <= ADDRESS_LENGTH) return deny(key, "permission-denied");
            return false;
          }
        },
        release() {
          closing = true;
          clearTimeout(expiryTimer);
          initialSync = undefined;
          releasePending();
          releaseRoom();
        },
      };
      return device;
    },
  };
  return access;
}
