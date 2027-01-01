import dns from "node:dns";
import { afterEach, expect, it, vi } from "vitest";
import { GITHUB_API } from "../src/config.js";
import { askGitHub } from "../src/github-api.js";
import { outboundRequest, PrivateAddressError } from "../src/net.js";
import { TOKEN } from "./github-fake.js";

/** With GitHub's real address, which nothing here ever reaches: its name leads into the own network. */

vi.mock("../src/net.js", async (original) => {
  const net = await original<typeof import("../src/net.js")>();
  return { ...net, outboundRequest: vi.fn(net.outboundRequest) };
});
afterEach(() => vi.restoreAllMocks());

it.each(["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1"])("the token isn't sent to %s, whatever GitHub's name leads to", async (address) => {
  const family = address.includes(":") ? 6 : 4;
  vi.spyOn(dns, "lookup").mockImplementation(((_name: string, _options: object, done: (error: null, found: dns.LookupAddress[]) => void) =>
    done(null, [{ address, family }])) as never);
  const asked = vi.mocked(outboundRequest);
  asked.mockClear();
  await expect(askGitHub(GITHUB_API, TOKEN, "/repos/acme/website")).rejects.toMatchObject({ problem: "unreachable" });
  expect(asked).toHaveBeenCalledTimes(1);
  await expect(asked.mock.results[0]!.value).rejects.toBeInstanceOf(PrivateAddressError);
});
