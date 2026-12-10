import type { IncomingMessage } from "node:http";
import { isIP, SocketAddress } from "node:net";

export type TrustedProxy = { addresses: readonly string[]; header: string };

export function canonicalAddress(value: string) {
  if (value.includes("%")) return undefined;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;
  const address = new SocketAddress({ address: value, family: "ipv6" }).address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  return mapped ? mapped[1] : address;
}

function sourceScope(address: string) {
  if (isIP(address) === 4) return address;
  const [before, after] = address.split("::");
  const prefix = before ? before.split(":") : [];
  if (after !== undefined) {
    const suffix = after ? after.split(":") : [];
    prefix.push(...Array<string>(8 - prefix.length - suffix.length).fill("0"), ...suffix);
  }
  return `${prefix.slice(0, 4).join(":")}::/64`;
}

/** The last hop must replace the configured header with exactly one client address. */
export function relaySource(proxy?: TrustedProxy) {
  const trusted = new Set(proxy?.addresses.map(canonicalAddress));
  return (request: IncomingMessage): string | undefined => {
    const peer = canonicalAddress(request.socket.remoteAddress ?? "");
    if (!peer) return undefined;
    if (!proxy || !trusted.has(peer)) return sourceScope(peer);
    const values = request.headersDistinct[proxy.header];
    if (!Array.isArray(values) || values.length !== 1) return undefined;
    const client = canonicalAddress(values[0]);
    return client === undefined ? undefined : sourceScope(client);
  };
}
