import { isTimerCommand, type TimerCommand } from "../../plugins/timer/core/wire";
import { mobilePersonalCommandSchema, type MobilePersonalCommand } from "../../reuse/personal";
import type { JournalCommand } from "../types";

// Personal commands share the journal and use their own server route.
const personalTypes = new Set<string>(mobilePersonalCommandSchema.options.map((schema) => schema.shape.type.value));

export function isPersonalCommand(command: { type: JournalCommand["type"] }): command is Exclude<MobilePersonalCommand, TimerCommand> {
  return personalTypes.has(command.type) && !isTimerCommand(command);
}

export type DiscussionCommand = Extract<MobilePersonalCommand, { type: "comment.reply" | "comment.resolve" }>;

export function isDiscussionCommand(command: JournalCommand): command is DiscussionCommand {
  return command.type === "comment.reply" || command.type === "comment.resolve";
}
