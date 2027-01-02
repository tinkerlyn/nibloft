import { mobileCommandFieldRevisionSchema } from "../../reuse/personal";
import { ConnectionError, record } from "../../connection/errors";
import {
  mobileCommandResultsSchema,
  mobilePersonalCommentHeadsResult,
  mobilePersonalCommentPageResult,
  mobilePersonalPageSchema,
  mobileCommentPeopleSchema,
  mobileTaskAssigneeDirectorySchema,
  type MobilePersonalCommand,
  type MobileTaskAssigneeDirectory,
  type MobilePersonalPage,
} from "../../reuse/personal";
import type { RequestOptions } from "../../connection/client";
import { timerObservation, type TimerObservation } from "../../plugins/timer/core/clock";

type Cursor = MobilePersonalPage["cursor"];
type StreamRequest = { cursor?: Cursor; includeTimer?: true; includeSavedSearches?: true; includeNotices?: true; includeSpaceFeatures?: true };
export type PersonalStreamPage = MobilePersonalPage & { timerClock?: TimerObservation };
type HeadRequest = { incarnation: string; pages: { id: string; sequence?: string }[] };
type PageRequest = { incarnation: string; id: string; cursor?: string };

export type PersonalThread = ReturnType<typeof mobilePersonalCommentPageResult.parse>["threads"][number];

export interface PersonalTransport {
  support(): {
    stream: boolean;
    pages: boolean;
    comments: boolean;
    commentWrites?: boolean;
    /** The server takes the format of what is written: without it, a new comment is plain. */
    commentFormats?: boolean;
    commentReactions?: boolean;
    commentFiles?: boolean;
    /** The server takes files for a comment from this iPad, and says of a comment which it has. */
    commentFileWrites?: boolean;
    tasks?: boolean;
    taskSetDueDate?: boolean;
    taskSetAssignees?: boolean;
    taskAssigneeDirectory?: boolean;
    reminders?: boolean;
    notifications?: boolean;
    timer?: boolean;
    timerSync?: boolean;
    timerTracking?: boolean;
    timerLogRenewal?: boolean;
    timerLogDestination?: boolean;
    savedSearches?: boolean;
    /** Every kind of notice, what is done with them, and watching pages. */
    notices?: boolean;
    /** Watching views, and adding other people to those who watch a page. */
    watchedViews?: boolean;
    /** Which features are on in the person's spaces. */
    spaceFeatures?: boolean;
  };
  savedSearchOrder?(session: string): Promise<string>;
  revalidateTimer?(): Promise<unknown>;
  snapshot(input: StreamRequest, session: string): Promise<PersonalStreamPage>;
  changes(input: StreamRequest & { cursor: Cursor; baseline?: string }, session: string): Promise<PersonalStreamPage>;
  heads(
    input: HeadRequest,
    session: string,
    beforeSend?: RequestOptions["beforeSend"],
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof mobilePersonalCommentHeadsResult.parse>>;
  page(
    input: PageRequest,
    session: string,
    beforeSend?: RequestOptions["beforeSend"],
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof mobilePersonalCommentPageResult.parse>>;
  commands(input: { incarnation: string; commands: MobilePersonalCommand[] }, session: string, guard?: Pick<RequestOptions, "beforeSend">): Promise<ReturnType<typeof mobileCommandResultsSchema.parse>>;
  /** The people "@" offers in a comment on a page, to whoever may write one. */
  commentPeople?(pageId: string, session: string, signal?: AbortSignal): Promise<Omit<MobileTaskAssigneeDirectory, "groups">>;
  /** The browser's @ directory for one page's tasks, the same people, groups and guest rules. */
  taskAssignees?(pageId: string, session: string, signal?: AbortSignal): Promise<MobileTaskAssigneeDirectory>;
}

export function personalTransport(
  request: (session: string, route: string, options?: RequestOptions) => Promise<unknown>,
  support: PersonalTransport["support"],
  revalidateTimer?: PersonalTransport["revalidateTimer"],
): PersonalTransport {
  async function stream(route: string, body: StreamRequest, session: string): Promise<PersonalStreamPage> {
    let timerClock: TimerObservation | undefined;
    const response = await request(session, "/personal" + route, {
      method: "POST",
      body,
      ...(support().timerSync && {
        observeServerClock: (date, reading) => {
          timerClock = timerObservation(date, reading);
        },
      }),
    });
    const page = mobilePersonalPageSchema.parse(response);
    return timerClock ? { ...page, timerClock } : page;
  }
  return {
    support,
    revalidateTimer,
    async savedSearchOrder(session) {
      const result = await request(session, "/library/saved-searches");
      return mobileCommandFieldRevisionSchema.parse(record(result).orderRevision);
    },
    snapshot: (input, session) => stream("/snapshot", input, session),
    changes: (input, session) => stream("/changes", input, session),
    async heads(input, session, beforeSend, signal) {
      return mobilePersonalCommentHeadsResult.parse(await request(session, "/personal/comments/pages", { method: "POST", body: input, beforeSend, signal }));
    },
    async page({ incarnation, id, cursor }, session, beforeSend, signal) {
      const query =
        "id=" + encodeURIComponent(id) + "&incarnation=" + encodeURIComponent(incarnation) + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      return mobilePersonalCommentPageResult.parse(await request(session, "/personal/comments/page?" + query, { beforeSend, signal }));
    },
    async commentPeople(pageId, session, signal) {
      return mobileCommentPeopleSchema.parse(await request(session, "/personal/comments/people?pageId=" + encodeURIComponent(pageId), { signal }));
    },
    async taskAssignees(pageId, session, signal) {
      return mobileTaskAssigneeDirectorySchema.parse(await request(session, "/personal/tasks/assignees?pageId=" + encodeURIComponent(pageId), { signal }));
    },
    async commands(input, session, guard) {
      const response = mobileCommandResultsSchema.parse(await request(session, "/personal/commands", { method: "POST", body: input, ...guard }));
      for (const [index, outcome] of response.outcomes.entries()) {
        const command = input.commands[index];
        if (
          (command?.type === "comment.reply" || command?.type === "comment.create") &&
          outcome.outcome === "applied" &&
          (typeof outcome.target.fields.commentId?.value !== "string" ||
            outcome.target.id !== command.payload.id ||
            (command.type === "comment.create" && outcome.target.fields.commentId.value !== command.payload.commentId))
        ) {
          throw new ConnectionError("malformed");
        }
      }
      return response;
    },
  };
}
