import type { ReadTransaction, Task } from "../storage";
import { apiError, ConnectionError } from "../connection/errors";
import { MOBILE_COMMAND_BATCH_MAX, MOBILE_COMMAND_REVISIONS_BATCH_MAX, type MobileCommandRevisionsBatch } from "../reuse/contracts";
import { isTimerCommand } from "../plugins/timer/core/wire";
import { readOutbox, targetId, type Entry } from "./outbox";
import { isPersonalCommand } from "./personal/commands";
import type { CommandContext, SyncTransport } from "./types";

type Revision = Awaited<ReturnType<SyncTransport["revisions"]>>;
type Answers = Map<string, Revision | ConnectionError>;
type Reader = Pick<SyncTransport, "revisions">;

/**
 * The queue as a planning pass meets it, one slot per queued command: the row or page whose base it may read, or
 * `""` for a command that reads none. A `null` marks where a command batch must end: before a command of another
 * route, and on both sides of a timer command, a gallery creation, or a reciprocal relation edit that may wait for an
 * earlier write.
 */
export type RevisionSlots = readonly (string | null)[];

/** What one sync pass learned about the batched route, kept across its command batches. */
export type RevisionPass = { refused: boolean; window: number };
export const revisionPass = (): RevisionPass => ({ refused: false, window: MOBILE_COMMAND_BATCH_MAX });

const pending = (entry: Entry) => entry.state === "queued" || entry.state === "sent";
const route = ({ command }: Entry) => (isPersonalCommand(command) ? "personal" : "commands");

/**
 * Rows and pages a planning pass may read signed bases for, in queue order: the rows of queued cell edits, and the
 * targets of page and row edits from another session or generation, which are checked again before sending.
 */
export function* revisionCandidates(tx: ReadTransaction, context: CommandContext): Task<RevisionSlots> {
  const entries = (yield* readOutbox(tx)).filter(pending);
  const created = new Set(entries.flatMap(({ command }) => (command.type === "row.create" || command.type === "page.create" ? [command.payload.id] : [])));
  return entries.flatMap((entry, index): (string | null)[] => {
    const { command } = entry;
    const previous = entries[index - 1];
    const alone = isTimerCommand(command) || command.type === "gallery.create" || !!entry.effect.twinFields?.length;
    const lineageChanged = entry.session !== context.session || entry.generation !== context.generation;
    const edit =
      command.type === "row.setCells" ||
      (lineageChanged && /^(page|row)\./.test(command.type) && command.type !== "row.create" && command.type !== "page.create");
    const id = edit ? targetId(command) : undefined;
    const slot = id && !created.has(id) ? id : "";
    if (alone) return [null, slot, null];
    return previous && route(previous) !== route(entry) ? [null, slot] : [slot];
  });
}

/**
 * Reads the field-less bases of one command batch through the batched route when the server announces it, and
 * one request per row otherwise. Each answer, refusal included, is what the single request would give. The reader
 * keeps its answers for one command batch only: nothing is sent while a batch plans, and the next one reads afresh.
 *
 * `limit` is the most commands the batch being planned can hold: a read asks for the requested row and the rows of
 * the next commands up to that many, stopping where the batch must end. A window of one reads directly. The pass
 * remembers a refused route or a malformed reply, and halves its window for the rest of the pass when an answer was
 * too large.
 */
export function batchedRevisions(transport: SyncTransport, session: string, slots: RevisionSlots, pass: RevisionPass, limit: number): Reader {
  const direct: Reader = { revisions: (id, requested, field) => transport.revisions(id, requested, field) };
  if (!transport.revisionsBatch || transport.supportsRevisionsBatch?.() !== true) return direct;
  const batch = transport.revisionsBatch.bind(transport);
  const loads = new Map<string, Promise<Answers>>();
  // A server error reads this batch's rows one by one, so a bad row fails only when planning reaches it.
  let failed = false;
  const window = () => Math.min(limit, pass.window, MOBILE_COMMAND_REVISIONS_BATCH_MAX);

  function load(id: string) {
    const ids = [id];
    const start = slots.indexOf(id);
    if (start >= 0) {
      for (let index = start + 1; index < slots.length && index - start < window(); index++) {
        const next = slots[index];
        if (next === null) break;
        if (next && next !== "preferences" && !ids.includes(next) && !loads.has(next)) ids.push(next);
      }
    }
    const answers = batch(ids, session).then((reply) => answersFrom(ids, reply));
    answers.catch(() => undefined);
    for (const each of ids) loads.set(each, answers);
    return answers;
  }

  return {
    async revisions(id, requested, field) {
      for (;;) {
        if (field || id === "preferences" || failed || pass.refused || window() <= 1 || (requested !== undefined && requested !== session)) {
          return direct.revisions(id, requested, field);
        }
        const loading = loads.get(id) ?? load(id);
        let answers: Answers;
        try {
          answers = await loading;
        } catch (error) {
          for (const [key, value] of loads) if (value === loading) loads.delete(key);
          if (!(error instanceof ConnectionError)) throw error;
          const { status, serverCode } = error.details;
          if (status === 400 && serverCode === "batch_too_large") pass.window = Math.floor(window() / 2);
          // A reply that does not answer the request it was sent for is not used; the pass reads singly.
          else if (refusesRoute(error) || error.code === "malformed") pass.refused = true;
          else if (status !== undefined && status >= 500) failed = true;
          // Throttling, the network and credentials stop the pass as on a single request.
          else throw error;
          continue;
        }
        const answer = answers.get(id);
        if (!answer) throw new ConnectionError("malformed");
        if (answer instanceof ConnectionError) throw answer;
        return answer;
      }
    },
  };
}

function refusesRoute(error: ConnectionError) {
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
