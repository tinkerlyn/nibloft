import { z } from "zod";

/**
 * What a module's manifest declares ("module"): a feature of Nibloft that administrators can switch off like a plugin.
 * Everything it names disappears with it. Checked when the plugin loads, and read only from the plugins that ship with
 * the app. See "Modules" in docs/PLUGINS.md.
 */
const moduleSchema = z.strictObject({
  /** Routes of the server, as registered: each stands for itself and for all the routes under it. */
  routes: z.array(z.string().regex(/^\/api(?:\/[\w-]+)+$/, "not a route under /api")).default([]),
  /** Places of the web app (apps/web/src/routes.tsx), with their sidebar button, palette command and code. */
  places: z.array(z.string().regex(/^(?:\/[\w-]+)+$/, "not a place of the app")).default([]),
});
export type ModuleParts = z.infer<typeof moduleSchema>;

/** The declaration, or undefined (with a warning) when any of it is wrong: a feature is never switched off in part. */
export function readModule(input: unknown, warn: (message: string) => void): ModuleParts | undefined {
  if (input === undefined) return;
  const { data, error } = moduleSchema.safeParse(input);
  if (error) warn(`module refused: ${error.issues.map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(": ")).join("; ")}`);
  return data;
}
