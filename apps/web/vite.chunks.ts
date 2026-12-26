import type { Plugin } from "vite";

/**
 * Keeps the files a visit starts with few. Left alone, every bit of code that two screens share becomes a file of its
 * own: some twenty for the signed-in app, most of them under 2 kB. Without HTTP/2 a browser fetches six at a time, and
 * reading the session then waits in that queue.
 */
export function fewFiles(): Plugin {
  let publicPage = new Set<string>();
  let app = new Set<string>();
  return {
    name: "nibloft-few-files",
    apply: "build",
    // What each part (src/lib/screens.ts) needs as soon as it is loaded.
    buildEnd() {
      const needs = (file: string) => {
        const found = new Set([...this.getModuleIds()].filter((id) => id.endsWith(file)));
        for (const id of found) for (const needed of this.getModuleInfo(id)?.importedIds ?? []) found.add(needed);
        return found;
      };
      publicPage = needs("/apps/web/src/pages/PublicPage.tsx");
      app = needs("/apps/web/src/places.ts");
    },
    config: () => ({
      build: {
        rolldownOptions: {
          output: {
            // Each takes the dependencies of its modules along, so what the app starts with has to be taken first.
            // Never with `includeDependenciesRecursively: false`: that builds, but the editor then fails to start.
            codeSplitting: {
              groups: [
                { name: "start", tags: ["$initial"], priority: 3 },
                { name: "editor", test: (id: string) => publicPage.has(id), priority: 2 },
                { name: "app", test: (id: string) => app.has(id), priority: 1 },
              ],
            },
          },
        },
      },
    }),
  };
}
