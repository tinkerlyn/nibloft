import type { ReadTransaction, Task } from "../storage";
import { apiError, ConnectionError } from "../connection/errors";
import { MOBILE_COMMAND_BATCH_MAX, MOBILE_COMMAND_REVISIONS_BATCH_MAX, type MobileCommandRevisionsBatch } from "../reuse/contracts";
import { readOutbox, targetId, type Entry } from "./outbox";
import type { CommandContext, SyncTransport } from "./types";

type Revision = Awaited<ReturnType<SyncTransport["revisions"]>>;
type Answers = Map<string, Revision | ConnectionError>;
type Reader = Pick<SyncTransport, "revisions">;

const pending = (entry: Entry) => entry.state === "queued" || entry.state === "sent";

/**
 * Rows and pages a planning pass may read signed bases for, in queue order: the rows of queued cell edits, and the
 * targets of page and row edits from another session or generation, which are checked again before sending.
 */
export function* revisionCandidates(tx: ReadTransaction, context: CommandContext): Task<string[]> {
  const entries = (yield* readOutbox(tx)).filter(pending);
  const created = new Set(entries.flatMap(({ command }) => (command.type === "row.create" || command.type === "page.create" ? [command.payload.id] : [])));
  const ids = new Set<string>();
  for (const entry of entries) {
    const { command } = entry;
    const lineageChanged = entry.session !== context.session || entry.generation !== context.generation;
    const edit =
      command.type === "row.setCells" ||
      (lineageChanged && /^(page|row)\./.test(command.type) && command.type !== "row.create" && command.type !== "page.create");
    const id = edit ? targetId(command) : undefined;
    if (id && !created.has(id)) ids.add(id);
  }
  return [...ids];
}

/**
 * Reads the field-less bases of one planning pass through the batched route when the server announces it, and
 * one request per row otherwise. Each answer, refusal included, is what the single request would give. The reader
 * keeps its answers for one pass only: the queue sends nothing while a pass plans, and the next pass reads afresh.
 */
export function batchedRevisions(transport: SyncTransport, session: string, candidates: readonly string[]): Reader {
  const direct: Reader = { revisions: (id, requested, field) => transport.revisions(id, requested, field) };
  if (!transport.revisionsBatch || transport.supportsRevisionsBatch?.() !== true) return direct;
  const batch = transport.revisionsBatch.bind(transport);
  const loads = new Map<string, Promise<Answers>>();
  const position = new Map(candidates.map((id, index) => [id, index]));
  let unavailable = false;

  function load(id: string) {
    // This row and the next ones the pass will reach, up to one command batch of rows.
    const ids = [id];
    const start = (position.get(id) ?? -1) + 1;
    for (let index = start; index < candidates.length && ids.length < Math.min(MOBILE_COMMAND_BATCH_MAX, MOBILE_COMMAND_REVISIONS_BATCH_MAX); index++) {
      const next = candidates[index]!;
      if (!loads.has(next) && next !== id) ids.push(next);
    }
    const answers = batch(ids, session).then((reply) => answersFrom(ids, reply));
    answers.catch(() => undefined);
    for (const each of ids) loads.set(each, answers);
    return answers;
  }

  return {
    async revisions(id, requested, field) {
      if (field || unavailable || (requested !== undefined && requested !== session)) return direct.revisions(id, requested, field);
      const loading = loads.get(id) ?? load(id);
      let answers: Answers;
      try {
        answers = await loading;
      } catch (error) {
        for (const [key, value] of loads) if (value === loading) loads.delete(key);
        // A server that refuses the route or the size answers each row alone. Throttling, outages and
        // credential errors stop the pass as they would on a single request.
        if (!(error instanceof ConnectionError && fallsBack(error))) throw error;
        unavailable = true;
        return direct.revisions(id, requested, field);
      }
      const answer = answers.get(id);
      if (!answer) throw new ConnectionError("malformed");
      if (answer instanceof ConnectionError) throw answer;
      return answer;
    },
  };
}

function fallsBack(error: ConnectionError) {
  const { status, serverCode } = error.details;
  return status === 400 || status === 404 || status === 405 || (status === 403 && serverCode === "mobile_route_not_allowed");
}

function answersFrom(ids: string[], reply: MobileCommandRevisionsBatch): Answers {
  if (reply.results.length !== ids.length) throw new ConnectionError("malformed");
  return new Map(
    ids.map((id, index): [string, Revision | ConnectionError] => {
      const result = reply.results[index]!;
      if ("target" in result) {
        if (result.target.id !== id) throw new ConnectionError("malformed");
        return [id, { incarnation: reply.incarnation, ...result.target }];
      }
      // Credentials, throttling and outages belong to the whole request, never to one row.
      if (result.status === 401 || result.status === 429) throw new ConnectionError("malformed");
      return [id, apiError(result.status, { error: result.error, message: result.message })];
    }),
  );
}
