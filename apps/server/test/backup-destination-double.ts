import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { BackupDestinationS3Settings } from "../src/machine/backup-destination-s3.js";
import { authorization } from "../src/s3.js";

export function fakeBackupDestinationS3() {
  const policies = new Map<string, { settings: BackupDestinationS3Settings; root: string }>();
  const objects = new Map<string, Buffer>();
  const events: { root: string; key: string; method: string }[] = [];
  const fault: { at?: (method: string, key: string) => Promise<"corrupt" | "lost" | "no_checksum" | "redirect" | void> } = {};

  function target(prefix: string, generation: string, credential = prefix, endpoint = "https://private-destinations.example.test") {
    const settings = {
      endpoint,
      bucket: "private-backups",
      region: "fixture-1",
      prefix: `${prefix}/`,
      accessKeyId: `fixture-key-${credential}`,
      secretAccessKey: `fixture-secret-${credential}`,
      pathStyle: true,
      verifiedCreateOnly: true,
    } as const;
    const root = `/${settings.bucket}/${settings.prefix}${generation}/`;
    policies.set(settings.accessKeyId, { settings, root });
    return { settings, root };
  }

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init!.method!;
    const headers = new Headers(init!.headers);
    const auth = headers.get("authorization")!;
    const policy = policies.get(/Credential=([^/]+)/.exec(auth)?.[1] ?? "");
    if (!policy || url.origin !== policy.settings.endpoint || !url.pathname.startsWith(policy.root)) {
      return new Response(null, { status: 403 });
    }
    const key = url.pathname.slice(policy.root.length);
    expect(init?.redirect).toBe("error");
    expect(url.search).toBe("");
    expect(key).toMatch(/^(?:captures\/[0-9a-f-]+|staging\/[0-9a-f-]+\/[0-9a-f-]+)\.zip$/);
    headers.delete("authorization");
    headers.set("host", url.host);
    const [day, time] = headers.get("x-amz-date")!.split("T");
    const at = new Date(`${day!.slice(0, 4)}-${day!.slice(4, 6)}-${day!.slice(6, 8)}T${time!.slice(0, 2)}:${time!.slice(2, 4)}:${time!.slice(4)}`);
    expect(auth).toBe(
      authorization(policy.settings, {
        method,
        path: url.pathname,
        query: {},
        headers: Object.fromEntries(headers),
        payloadHash: headers.get("x-amz-content-sha256")!,
        at,
      }),
    );
    events.push({ root: policy.root, key, method });
    const behavior = await fault.at?.(method, key);
    if (method === "PUT") {
      expect(headers.get("if-none-match")).toBe("*");
      const bytes = Buffer.from(await new Response(init!.body).arrayBuffer());
      const digest = createHash("sha256").update(bytes).digest();
      expect(headers.get("content-length")).toBe(String(bytes.length));
      expect(headers.get("x-amz-content-sha256")).toBe(digest.toString("hex"));
      const checksum = digest.toString("base64");
      expect(headers.get("x-amz-checksum-sha256")).toBe(checksum);
      if (objects.has(url.pathname)) return new Response(null, { status: 412 });
      if (behavior === "redirect") return new Response(null, { status: 307, headers: { location: "https://foreign.example.test" } });
      objects.set(url.pathname, bytes);
      if (behavior === "lost") throw new Error("Uncertain fixture acknowledgement with private transport detail");
      return new Response(null, { headers: behavior === "no_checksum" ? {} : { "x-amz-checksum-sha256": checksum } });
    }
    if (method === "DELETE") {
      expect(key.startsWith("staging/")).toBe(true);
      objects.delete(url.pathname);
      return new Response(null, { status: 204 });
    }
    expect(method).toBe("GET");
    const object = objects.get(url.pathname);
    if (!object) return new Response(null, { status: 404 });
    const bytes = Uint8Array.from(object);
    if (behavior === "corrupt") bytes[0] ^= 0xff;
    return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  };
  return { target, transport, objects, events, fault };
}
