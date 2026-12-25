import type { AwarenessEntry } from "./protocol";

/** Someone else on the page: one entry per open copy of it, as in the web app. */
export type Peer = { readonly clientId: number; readonly name: string; readonly color: string };

/** A client renews its presence about every 15 seconds; one that has not for this long is gone. */
export const PRESENCE_TIMEOUT = 30_000;
/** More names than anyone can read. A room has as many clients as the server admits. */
const MOST_PEERS = 50;
const NAME_LENGTH = 200;

/** The web app's colour for a person (`colorFor` in apps/web/src/editor/PageEditor.tsx): everyone sees the same one. */
const COLORS = ["#e11d48", "#ea580c", "#ca8a04", "#16a34a", "#0891b2", "#2563eb", "#7c3aed", "#c026d3"] as const;
export function personColor(userId: string): string {
  let hash = 0;
  for (const character of userId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length]!;
}

/** The name and colour in another client's state. The server relays states unread, so nothing about them is certain. */
function person(state: unknown): Pick<Peer, "name" | "color"> | undefined {
  const user = (state as { user?: { name?: unknown; color?: unknown } } | null)?.user;
  if (typeof user?.name !== "string") return;
  const color = typeof user.color === "string" && /^#[\da-f]{6}$/i.test(user.color) ? user.color : COLORS[0];
  return { name: user.name.trim().slice(0, NAME_LENGTH) || "?", color };
}

/** Who else is in a room. It is kept in memory only, and forgotten with the connection. */
export class Peers {
  private readonly clients = new Map<number, { clock: number; at: number; peer?: Peer; old?: boolean }>();
  private shown: readonly Peer[] = [];

  /** The people there, in the order they came. The same array until someone comes, leaves or changes their name. */
  get list() {
    return this.shown;
  }

  /** Takes a presence message; `own` are the IDs of this device's connections. Returns whether the list changed. */
  apply(entries: readonly AwarenessEntry[], own: ReadonlySet<number>, now: number): boolean {
    for (const { clientId, clock, state } of entries) {
      const known = this.clients.get(clientId);
      if (own.has(clientId) || (known && !known.old && (clock < known.clock || (clock === known.clock && state !== null)))) continue;
      const found = person(state);
      this.clients.set(clientId, { clock, at: now, peer: found && { clientId, ...found } });
    }
    return this.publish();
  }

  /** Forgets those who have not renewed their presence. */
  expire(now: number): boolean {
    for (const [id, { at }] of this.clients) if (now - at >= PRESENCE_TIMEOUT) this.clients.delete(id);
    return this.publish();
  }

  /** The connection ended: whoever a new one does not name again is dropped with `dropOld`. */
  age() {
    for (const client of this.clients.values()) client.old = true;
  }

  dropOld(): boolean {
    for (const [id, { old }] of this.clients) if (old) this.clients.delete(id);
    return this.publish();
  }

  clear(): boolean {
    this.clients.clear();
    return this.publish();
  }

  private publish() {
    const next = [...this.clients.values()].flatMap(({ peer }) => (peer ? [peer] : [])).slice(0, MOST_PEERS);
    const same = (peer: Peer, other: Peer | undefined) =>
      peer.clientId === other?.clientId && peer.name === other.name && peer.color === other.color;
    if (next.length === this.shown.length && next.every((peer, index) => same(peer, this.shown[index]))) return false;
    this.shown = next;
    return true;
  }
}
