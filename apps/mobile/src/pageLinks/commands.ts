import type { MobileLinkCommand } from "../reuse/pageLinks";

/**
 * Adding to and removing from the section "Links" of a page. These commands have no base, each says what should be there,
 * and the same one again changes nothing. So they are sent as they were made, whatever sign-in that was under.
 */
export function isLinkCommand(command: { type: string }): command is MobileLinkCommand {
  return command.type.startsWith("webLink.") || command.type.startsWith("pageLink.");
}
