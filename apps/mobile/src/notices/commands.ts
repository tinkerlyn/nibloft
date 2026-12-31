import type { MobileNoticeCommand } from "../reuse/notices";

/**
 * What a person does with their notices, and watching a page or a view. These commands have no base and concern the person alone, and the
 * same one again changes nothing. So they are sent as they were made, whatever sign-in that was under.
 */
export function isNoticeCommand(command: { type: string }): command is MobileNoticeCommand {
  return command.type.startsWith("notices.") || isWatchCommand(command);
}
export type WatchCommand = Extract<MobileNoticeCommand, { type: "page.watch" | "view.watch" }>;
export const isWatchCommand = (command: { type: string }): command is WatchCommand => command.type === "page.watch" || command.type === "view.watch";
