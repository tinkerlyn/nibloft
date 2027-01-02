import { createContext, useEffect, useMemo, useState } from "react";
import type { MobileFeatureSpace } from "../reuse/features";
import type { PageTree, SyncEngine } from "../sync";

/** Which features are on in the person's spaces, as the last sync said. */
export type Features = {
  /** The server tells devices. Else nothing of a feature shows here. */
  supported: boolean;
  /** Absent until this iPad's copy has been read. */
  spaces?: ReadonlyMap<string, MobileFeatureSpace>;
  /** Spaces they are a member of. Nobody is told of the features of another. */
  members: ReadonlySet<string>;
};

export const noFeatures: Features = { supported: false, members: new Set() };
export const FeaturesContext = createContext<Features>(noFeatures);

export const isOn = ({ spaces }: Features, feature: string, spaceId: string) => !!spaces?.get(spaceId)?.features.some(({ id }) => id === feature);

/** Read once, and again when a sync or a change of account brings something else. It never asks the server. */
export function useFeatures(engine: SyncEngine | undefined, tree: PageTree): Features {
  const [read, setRead] = useState<{ engine: SyncEngine; supported: boolean; spaces: MobileFeatureSpace[] }>();
  useEffect(() => {
    const source = engine?.featureSpaces;
    if (!source) return;
    let latest = 0;
    let known: string | undefined;
    const update = () => {
      const at = ++latest;
      const supported = source.supported();
      void source
        .read()
        .catch(() => [])
        .then((spaces) => {
          if (at !== latest) return;
          // Every sync writes to these tables: what says the same draws nothing again.
          const text = JSON.stringify([supported, spaces]);
          if (text === known) return;
          known = text;
          setRead({ engine, supported, spaces });
        });
    };
    const stop = source.subscribe(update);
    update();
    return () => {
      latest = -1;
      stop();
    };
  }, [engine]);
  return useMemo(() => {
    if (!read || read.engine !== engine) return noFeatures;
    const members = new Set(tree.spaces.map(({ space }) => space.id));
    return { supported: read.supported, members, spaces: new Map(read.spaces.flatMap((space) => (members.has(space.id) ? [[space.id, space]] : []))) };
  }, [read, engine, tree.spaces]);
}
