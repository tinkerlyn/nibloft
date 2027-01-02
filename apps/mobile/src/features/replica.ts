import type { MobileFeatureSpace } from "../reuse/features";
import type { Replica } from "../storage";
import { readCatalogState } from "../sync/catalog";
import { recoveryLocked } from "../sync/outbox";
import { readPersonalFrames, readPersonalState } from "../sync/personal/store";
import type { SyncServices } from "../sync/types";

const tables = ["personal_sync", "personal_frames", "sync_catalog", "sync_recovery"];

/**
 * The spaces where features are on, from this iPad's copy: what the last sync brought. Nothing is asked of the server here.
 * Empty on a server that doesn't tell devices (0.6.0 and earlier), for guests, and where no feature is on: all the same.
 */
export class FeatureSpaces {
  constructor(
    private readonly replica: Replica,
    private readonly services: SyncServices,
    private readonly active: () => boolean,
    private readonly subscribeStatus: (listener: () => void) => () => void,
  ) {}

  supported = () => this.services.transport.personal?.support().spaceFeatures === true;
  private readable = () => this.active() && this.supported();

  subscribe = (listener: () => void) => {
    let readable = this.readable();
    const status = this.subscribeStatus(() => {
      if (this.readable() === readable) return;
      readable = !readable;
      listener();
    });
    const data = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => tables.includes(table))) listener();
    });
    return () => {
      status();
      data();
    };
  };

  read = async (): Promise<MobileFeatureSpace[]> => {
    if (!this.readable()) return [];
    const spaces = await this.replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      const personal = yield* readPersonalState(tx);
      if (!catalog || catalog.reset || !personal?.spaceFeatures || (yield* recoveryLocked(tx))) return [];
      if (personal.session !== catalog.session || personal.cursor.generation !== catalog.watermark.incarnation) return [];
      const [frame] = yield* readPersonalFrames(tx, "spaceFeatures");
      return frame?.kind === "spaceFeatures" ? frame.value.spaces : [];
    });
    return this.readable() ? spaces : [];
  };
}
