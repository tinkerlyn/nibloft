import type { Replica } from "../../storage/replica";
import { accessTables, readLiveAccess } from "./access";
import { LiveRoom, type LivePane, type LiveServices, type LiveTarget } from "./room";

export type { LivePane, LiveTarget } from "./room";

/** The server admits this many rooms a device session. */
export const ROOMS = 4;

export type LiveOptions = Omit<LiveServices, "access">;

/** One account's live rooms, one per page on screen. They close with the account's editing sessions (`DocumentEditing`). */
export class LiveRooms {
  private readonly rooms = new Map<string, LiveRoom>();
  private readonly services: LiveServices;
  private readonly stopWatch: () => void;
  private destroyed = false;

  constructor(replica: Replica, options: LiveOptions) {
    this.services = {
      ...options,
      access: (pageId) => replica.readSnapshot((tx) => readLiveAccess(tx, replica, pageId)),
    };
    this.stopWatch = replica.subscribe(({ changes }) => {
      if (this.rooms.size && changes.some(({ table }) => accessTables.has(table))) this.changed();
    });
  }

  /** A pane that shows the page. The page's room lasts until its last pane closes. */
  open(pageId: string, target: LiveTarget): LivePane | undefined {
    if (this.destroyed) return;
    let room = this.rooms.get(pageId);
    if (!room) {
      const admits = (asking: LiveRoom) => [...this.rooms.values()].filter((other) => other !== asking && other.connected).length < ROOMS;
      const left = (closed: LiveRoom) => {
        if (this.rooms.get(pageId) === closed) this.rooms.delete(pageId);
        // Its place at the server is free for a page that waited for one.
        this.changed();
      };
      this.rooms.set(pageId, (room = new LiveRoom(pageId, this.services, admits, left)));
    }
    return room.join(target);
  }

  /** The app returned to the foreground, or the connection did: every room tries at once. */
  wake() {
    for (const room of this.rooms.values()) room.wake();
  }

  /** The app moved to the background or the connection went (`LiveServices.online`), or access may have changed. */
  changed() {
    for (const room of this.rooms.values()) room.changed();
  }

  destroy() {
    this.destroyed = true;
    this.stopWatch();
    for (const room of [...this.rooms.values()]) room.destroy();
    this.rooms.clear();
  }
}
