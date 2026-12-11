import type { ButtonConfigInput } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { timeOrderedId } from "../src/audit.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import type { Client } from "./helpers.js";

export const formSource = { blockId: "feedback" };

export function sharingHeaders(app: FastifyInstance, auth: Record<string, string>, id = timeOrderedId()): Record<string, string> {
  return { ...auth, "idempotency-key": id, "x-nibloft-generation": mobileGeneration(app.db) };
}

export function pauseAfter<T, R>(prepare: (input: T) => Promise<R>, count = 1) {
  let remaining = count;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const run = async (input: T) => {
    const staged = await prepare(input);
    if (--remaining === 0) markStarted();
    await paused;
    return staged;
  };
  return { started, resume, run };
}

export async function formFixture(owner: Client) {
  const space = await catalogSpace(owner, "Sharing workspace");
  const page = await owner.createPage(space, "Feedback");
  const { database } = ok(await owner.post("/api/databases", { workspaceId: space, parentId: null, title: "Suggestions" }));
  const titleField = database.properties.find((p: { type: string }) => p.type === "title").id;
  const publish: ButtonConfigInput = {
    label: "Send",
    form: { title: "Feedback form", fields: [{ id: "answer", label: "Suggestion", type: "text", required: true }] },
    steps: [{ type: "add_row", databaseId: database.id, values: { [titleField]: "{{form.Suggestion}}" } }],
  };
  ok(
    await owner.put(`/api/pages/${page}/content`, {
      content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: formSource.blockId, config: publish } }] },
    }),
  );
  return { page, publish, databaseId: database.id };
}
