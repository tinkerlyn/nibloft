import type { CaptureSender } from "./queue";

/** The discovery flag and authenticated command wire will be defined in #239. */
export function captureSender(operations: { commands?: object } | undefined, wire?: CaptureSender): CaptureSender & { supported: boolean } {
  const commands = operations?.commands;
  const advertised = !!commands && "capture" in commands && commands.capture === true;
  if (advertised && wire) return { supported: true, send: (capture) => wire.send(capture) };
  return { supported: false, send: async () => ({ kind: "retry-later", reason: advertised ? "client_wire_unavailable" : "unsupported_server" }) };
}
