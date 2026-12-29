import type { Plugin } from "vite";

/** Not the icons: which ones there are changes with the app's own code. */
const isLibrary = (id: string) => id.includes("/node_modules/") && !id.includes("/node_modules/lucide-react/");

const SHARED_INDEX = /\/packages\/shared\/src\/index\.ts$/;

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
        for (const id of found) {
          // It imports all of the package. What a part uses of that comes along with the modules that use it.
          if (SHARED_INDEX.test(id)) continue;
          for (const needed of this.getModuleInfo(id)?.importedIds ?? []) found.add(needed);
        }
        return found;
      };
      publicPage = needs("/apps/web/src/pages/PublicPage.tsx");
      app = needs("/apps/web/src/places.ts");
    },
    config: () => ({
      build: {
        rolldownOptions: {
          // Without this, whoever imports one thing of packages/shared starts with all of it. Its modules only define
          // things, but for one that translates Zod's own messages (i18n/zod.ts), which the web app never shows.
          treeshake: { moduleSideEffects: [{ test: /\/packages\/shared\/src\//, sideEffects: false }] },
          output: {
            // Each takes the dependencies of its modules along, so what the app starts with has to be taken first.
            // Never with `includeDependenciesRecursively: false`: that builds, but the editor then fails to start.
            // The libraries come before all else, and apart: their files mostly keep their names, and with them the copies
            // browsers have, when only the app's own code changed. Not always: they hold what the app uses of each library,
            // in the order it first imports them.
            codeSplitting: {
              groups: [
                { name: "libraries", test: isLibrary, tags: ["$initial"], priority: 5 },
                { name: "editor-libraries", test: (id: string) => isLibrary(id) && publicPage.has(id), priority: 4 },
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
