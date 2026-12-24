// Loads nothing else: run.ts checks its arguments with this before anything else happens.

import { domainToUnicode } from "node:url";

/** The names the server and the test issuer answer to, in place of the usual ones. */
export interface InteropHosts {
  appHost: string;
  issuerHost: string;
}

const USAGE = "Usage: node --import tsx test/interop/run.ts <new private folder> [--app-host <host> --issuer-host <host>]";
/** Lower-case ASCII labels under `.test`, which nobody can own (RFC 6761). No port, scheme, address or wildcard fits. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$/;
/** The longest common name a certificate can have (RFC 5280). */
const MAX_HOST_LENGTH = 64;

function isHost(host: unknown): host is string {
  if (typeof host !== "string" || host.length > MAX_HOST_LENGTH || !HOST.test(host)) return false;
  // An `xn--` label that stands for nothing decodes to nothing, or stays as it is since Node 26.
  const shown = domainToUnicode(host);
  // Origins are compared as URLs write them.
  return shown !== "" && !/(?:^|\.)xn--/.test(shown) && URL.parse(`https://${host}`)?.hostname === host;
}

/** Both names, checked, or an error. It doesn't repeat them: they can hold anything. */
export function checkHosts(hosts: InteropHosts): InteropHosts {
  const { appHost, issuerHost, ...others } = hosts;
  if (!isHost(appHost) || !isHost(issuerHost) || appHost === issuerHost || Object.keys(others).length) {
    throw new Error(`The app and the issuer need two different lower-case host names under .test, of ${MAX_HOST_LENGTH} characters at most.`);
  }
  return { appHost, issuerHost };
}

/** What follows `run.ts` on the command line: the folder, then both names or neither. */
export function parseArguments(args: string[]): { dir: string; hosts?: InteropHosts } {
  const [dir, ...options] = args;
  // An option in the folder's place is a mistake, not a folder: `./-name` still names one.
  if (!dir || dir.startsWith("-")) throw new Error(USAGE);
  if (!options.length) return { dir };
  const [firstName, first, secondName, second] = options;
  const given = new Map([
    [firstName, first],
    [secondName, second],
  ]);
  const appHost = given.get("--app-host");
  const issuerHost = given.get("--issuer-host");
  // Four arguments that give both names leave no room for one given twice or unknown.
  if (options.length !== 4 || appHost === undefined || issuerHost === undefined) throw new Error(USAGE);
  return { dir, hosts: checkHosts({ appHost, issuerHost }) };
}
