import { ConnectionError } from "../../connection/errors";
import {
  mobileCommandResultsSchema,
  mobilePersonalCommentHeadsResult,
  mobilePersonalCommentPageResult,
  mobilePersonalPageSchema,
  type MobilePersonalCommand,
  type MobilePersonalPage,
} from "../../reuse/personal";
import type { RequestOptions } from "../../connection/client";

type Cursor = MobilePersonalPage["cursor"];
type HeadRequest = { incarnation: string; pages: { id: string; sequence?: string }[] };
type PageRequest = { incarnation: string; id: string; cursor?: string };

export type PersonalThread = ReturnType<typeof mobilePersonalCommentPageResult.parse>["threads"][number];

export interface PersonalTransport {
  support(): { stream: boolean; pages: boolean; comments: boolean; commentWrites?: boolean; reminders?: boolean; notifications?: boolean };
  snapshot(input: { cursor?: Cursor }, session: string): Promise<MobilePersonalPage>;
  changes(input: { cursor: Cursor; baseline?: string }, session: string): Promise<MobilePersonalPage>;
  heads(input: HeadRequest, session: string): Promise<ReturnType<typeof mobilePersonalCommentHeadsResult.parse>>;
  page(input: PageRequest, session: string): Promise<ReturnType<typeof mobilePersonalCommentPageResult.parse>>;
  commands(input: { incarnation: string; commands: MobilePersonalCommand[] }, session: string): Promise<ReturnType<typeof mobileCommandResultsSchema.parse>>;
}

export function personalTransport(
  request: (session: string, route: string, options?: RequestOptions) => Promise<unknown>,
  support: PersonalTransport["support"],
): PersonalTransport {
  const post = (session: string, route: string, body: unknown) => request(session, "/personal" + route, { method: "POST", body });
  return {
    support,
    async snapshot(input, session) {
      return mobilePersonalPageSchema.parse(await post(session, "/snapshot", input));
    },
    async changes(input, session) {
      return mobilePersonalPageSchema.parse(await post(session, "/changes", input));
    },
    async heads(input, session) {
      return mobilePersonalCommentHeadsResult.parse(await post(session, "/comments/pages", input));
    },
    async page({ incarnation, id, cursor }, session) {
      const query =
        "id=" + encodeURIComponent(id) + "&incarnation=" + encodeURIComponent(incarnation) + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      return mobilePersonalCommentPageResult.parse(await request(session, "/personal/comments/page?" + query));
    },
    async commands(input, session) {
      const response = mobileCommandResultsSchema.parse(await post(session, "/commands", input));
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
