import { z } from "zod";
import { projectKeySchema } from "./row-keys.js";
import { adoptInput, type NamedItems } from "./tracker-adopt.js";

/**
 * Setting up a tracker of the feature "Product management" (docs/TRACKER_CONTRACTS.md, "Setting up a tracker"): what is asked, and
 * what a setup says of itself. The server does the work, step by step (apps/server/src/tracker-setup.ts), so that any client can
 * start one and any other can finish it.
 */

/** How a team works. It decides the types of work, the statuses and what the other questions start with. */
export const WAYS_OF_WORKING = ["software", "product", "general"] as const;
export type WayOfWorking = (typeof WAYS_OF_WORKING)[number];

export const ESTIMATES = ["points", "sizes", "hours", "none"] as const;
export type Estimate = (typeof ESTIMATES)[number];

interface Choices {
  estimate: Estimate;
  sprints: boolean;
  releases: boolean;
  /** A page with what is planned and what was released, ready to be published. It shows releases, so there is none without them. */
  roadmap: boolean;
}

/** What is answered for somebody who answers nothing else. */
export const DEFAULT_CHOICES: Record<WayOfWorking, Choices> = {
  software: { estimate: "points", sprints: true, releases: true, roadmap: false },
  product: { estimate: "sizes", sprints: false, releases: true, roadmap: false },
  general: { estimate: "none", sprints: false, releases: false, roadmap: false },
};

const name = z.string().trim().min(1).max(100);
export const newTrackerInput = z
  .strictObject({
    /** Of the tracker, and of the page its databases are on. */
    name,
    /** The first project. Its key is what the items are numbered with: WEB-1. */
    project: z.strictObject({ name, key: projectKeySchema }),
    way: z.enum(WAYS_OF_WORKING).default("software"),
    estimate: z.enum(ESTIMATES).optional(),
    sprints: z.boolean().optional(),
    releases: z.boolean().optional(),
    roadmap: z.boolean().optional(),
    /** The page to put it under. Absent or null: at the top of the space. Who can read that page can read the tracker. */
    parentId: z.string().min(1).max(64).nullable().default(null),
  })
  .transform((input) => {
    const all = { ...DEFAULT_CHOICES[input.way], ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) } as Choices &
      typeof input;
    return { ...all, roadmap: all.roadmap && all.releases };
  });
export type NewTrackerInput = z.input<typeof newTrackerInput>;
export type NewTrackerAnswers = z.output<typeof newTrackerInput>;

/** `id`: made by whoever starts it, so that a request sent twice starts one setup. Each kind has its own answers. */
export const startSetupInput = z.discriminatedUnion("kind", [
  z.strictObject({ id: z.uuid(), kind: z.literal("new"), answers: newTrackerInput }),
  z.strictObject({ id: z.uuid(), kind: z.literal("adopt"), answers: adoptInput }),
]);
export type StartSetup = z.input<typeof startSetupInput>;
export type SetupKind = z.output<typeof startSetupInput>["kind"];

/** Body of `continue`. `seen`: the `fingerprint` of the list of people, for a step that asks for it. */
export const continueSetupInput = z.strictObject({ seen: z.string().max(100).optional() });

/** Each kind of setup has its own of them, in its own order. Each has a name for people: `trackerSetup.step.<name>`. */
export const SETUP_STEPS = [
  "databases",
  "columns",
  "tracker",
  "links",
  "numbers",
  "project",
  "assign",
  "templates",
  "views",
  "layouts",
  "examples",
  "roadmap",
  "place",
  "sharing",
] as const;
export type SetupStepName = (typeof SETUP_STEPS)[number];

/** "open": it, or a part of it, can't be done yet. The setup is finished without it, and offers it once it can be done. */
export type SetupStepState = "waiting" | "done" | "open";

export interface TrackerSetupInfo {
  id: string;
  kind: SetupKind;
  /** Of the tracker. */
  name: string;
  /**
   * "running": somebody's request is at it. "stopped": the server was stopped, or a step failed (`failed`): it goes on where it
   * was. "finished": everything is there, with the possible exception of steps that are `open`.
   */
  state: "running" | "stopped" | "finished";
  steps: { name: SetupStepName; state: SetupStepState }[];
  /** The step that failed, and what the server said. */
  failed?: { step: SetupStepName; message: string };
  /** Steps left open that can be done now. */
  offers: SetupStepName[];
  /** Items that the step `assign` has left as they were, because they were locked. */
  left?: NamedItems;
  trackerId: string;
  /** What to open when it is finished: the database of the work items, whose first view is the board. */
  opens: string;
  createdAt: string;
}

/** How many items of a project, a sprint or a release there are, by where they stand. Cancelled ones are counted apart, as they belong to neither. */
export interface PartProgress {
  /** The database they are in: what changes there can change the numbers. */
  databaseId: string;
  done: number;
  started: number;
  /** All but the cancelled ones. */
  total: number;
  cancelled: number;
}

/** A key for a project from its name: the first letters of its words, or the first three of a single one. Empty if it has no letter A to Z. */
export function keyFromName(text: string): string {
  const words = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const key = words.length > 1 ? words.map((word) => word[0]).join("") : (words[0] ?? "").slice(0, 3);
  return key.replace(/^[0-9]+/, "").slice(0, 10);
}
