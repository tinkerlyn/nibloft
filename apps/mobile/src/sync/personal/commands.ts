import { isTimerCommand, type TimerCommand } from "../../plugins/timer/core/wire";
import { mobilePersonalCommandSchema, type MobilePersonalCommand } from "../../reuse/personal";
import type { JournalCommand } from "../types";

// Personal commands share the journal and use their own server route.
const personalTypes = new Set<string>(mobilePersonalCommandSchema.options.map((schema) => schema.shape.type.value));

export function isPersonalCommand(command: { type: JournalCommand["type"] }): command is Exclude<MobilePersonalCommand, TimerCommand> {
  return personalTypes.has(command.type) && !isTimerCommand(command);
}

export type CommentWrite = Extract<MobilePersonalCommand, { type: "comment.create" | "comment.edit" | "comment.delete" }>;
export type DiscussionCommand = CommentWrite | Extract<MobilePersonalCommand, { type: "comment.reply" | "comment.resolve" | "comment.react" }>;

export function isCommentWrite(command: JournalCommand): command is CommentWrite {
  return command.type === "comment.create" || command.type === "comment.edit" || command.type === "comment.delete";
}

export function isDiscussionCommand(command: JournalCommand): command is DiscussionCommand {
  return command.type === "comment.reply" || command.type === "comment.resolve" || command.type === "comment.react" || isCommentWrite(command);
}
