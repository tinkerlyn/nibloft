import type { CaptureSender } from "./queue";

/**
 * The server advertises `operations.commands.inboxCapture` (server mobile commands README, "Quick capture"). The
 * client-side command wire isn't built yet, so an advertised server still keeps notes queued here.
 */
export function captureSender(operations: { commands?: object } | undefined, wire?: CaptureSender): CaptureSender & { supported: boolean } {
  const commands = operations?.commands;
  const advertised = !!commands && "inboxCapture" in commands && commands.inboxCapture === true;
  if (advertised && wire) return { supported: true, send: (capture) => wire.send(capture) };
  return { supported: false, send: async () => ({ kind: "retry-later", reason: advertised ? "client_wire_unavailable" : "unsupported_server" }) };
}
