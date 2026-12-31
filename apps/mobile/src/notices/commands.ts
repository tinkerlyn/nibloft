import type { MobileNoticeCommand } from "../reuse/notices";

/**
 * What a person does with their notices, and watching a page. These commands have no base and concern the person alone, and the
 * same one again changes nothing. So they are sent as they were made, whatever sign-in that was under.
 */
export function isNoticeCommand(command: { type: string }): command is MobileNoticeCommand {
  return command.type.startsWith("notices.") || command.type === "page.watch";
}
