import { lazy, Suspense, useEffect, useState } from "react";
import { uuidv7 } from "../ids";
import { createMemorySurfaceStore, type MemorySurfaceStore } from "../store";
import { boardSeed, type BoardSeedName } from "./boardSeed";

// The surface as the page dispatch will load it: its own chunk.
const WhiteboardSurface = lazy(() => import("../whiteboard/WhiteboardSurface"));

declare global {
  interface Window {
    /** The harness's store, for scripted checks in a browser. Development builds only. */
    __whiteboard?: { store: MemorySurfaceStore; seedMs: number; pageId: string };
  }
}

/**
 * The Whiteboard surface alone, on a memory store, for development and reviews: `/__dev/whiteboard?seed=demo`. Only in
 * development builds (App.tsx loads it behind `import.meta.env.DEV`, so production bundles have no trace of it).
 *
 * Query: `seed` empty | demo | stress (20,000 mixed items, 5,000 of them around the origin; `items` and `dense` change
 * it), `page=<id>` (the camera is remembered per page), `readonly=1`, `public=1`, `latency=<ms>` (operations settle
 * later, as with a server), `slot=1` (toolbar in a host bar).
 */
export default function WhiteboardHarness() {
  const params = new URLSearchParams(window.location.search);
  const seedName = (params.get("seed") ?? "demo") as BoardSeedName;
  const readOnly = params.get("readonly") === "1";
  const publicView = params.get("public") === "1";
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const useSlot = params.get("slot") === "1";
  const [online, setOnline] = useState(true);

  // State, not a memo: StrictMode runs a memo twice and could keep the other store.
  const [{ store, seedMs, pageId }] = useState(() => {
    const started = performance.now();
    // A stable page id per seed, so that the remembered camera of each harness board comes back.
    const pageId =
      params.get("page") ??
      (seedName === "demo" ? "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60" : seedName === "stress" ? "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f61" : uuidv7());
    const seed = boardSeed(seedName, pageId, { items: Number(params.get("items")) || undefined, dense: Number(params.get("dense")) || undefined });
    const store = createMemorySurfaceStore(seed, {
      pageId,
      latency: Number(params.get("latency")) || undefined,
      readOnly: publicView ? "public" : undefined,
    });
    return { store, seedMs: performance.now() - started, pageId };
  });
  useEffect(() => {
    window.__whiteboard = { store, seedMs, pageId };
  }, [store, seedMs, pageId]);

  const link = (query: string, label: string) => (
    <a className="rounded px-1.5 py-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-800" href={`/__dev/whiteboard?${query}`}>
      {label}
    </a>
  );

  return (
    <div className="flex h-full flex-col bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-neutral-200 px-2 py-1 text-xs text-neutral-500 dark:border-neutral-800">
        <strong className="mr-2 font-medium text-neutral-700 dark:text-neutral-300">Whiteboard harness</strong>
        {link("seed=empty", "empty")}
        {link("seed=demo", "demo")}
        {link("seed=stress", "stress 20,000")}
        {link("seed=demo&readonly=1", "read-only")}
        {link("seed=demo&public=1", "public")}
        {link("seed=demo&latency=600&slot=1", "latency + slot")}
        <button
          type="button"
          className="ml-2 rounded px-1.5 py-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-800"
          onClick={() => {
            store.setOnline(!online);
            setOnline(!online);
          }}
        >
          {online ? "go offline" : "go online"}
        </button>
        <button
          type="button"
          className="rounded px-1.5 py-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-800"
          onClick={() => document.documentElement.classList.toggle("dark")}
        >
          theme
        </button>
        {useSlot && <div ref={setSlot} className="ml-auto min-w-0 flex-1 basis-full" data-harness-slot />}
      </div>
      <div className="min-h-0 flex-1">
        <Suspense fallback={null}>
          <WhiteboardSurface pageId={pageId} store={store} canEdit={!readOnly} publicView={publicView} toolbarSlot={useSlot ? slot : undefined} />
        </Suspense>
      </div>
    </div>
  );
}
