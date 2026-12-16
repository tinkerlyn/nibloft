import { Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { downloadWire } from "../../src/downloads/wire";
import { content, generation, hash, identity, type fixture } from "./fixtures";

export const linkedAsset = { id: "linked-asset", hash: hash(content), size: content.length, reason: null };
export const independentAsset = { ...linkedAsset, id: "independent-asset" };

export function linkedAttachment(f: Awaited<ReturnType<typeof fixture>>) {
  const doc = new Doc();
  const paragraph = new XmlElement("paragraph");
  const link = new XmlText();
  link.insert(0, "Open the attachment", { link: { href: "/api/attachments/" + linkedAsset.id } });
  paragraph.insert(0, [link]);
  doc.getXmlFragment("default").insert(0, [paragraph]);
  const update = encodeStateAsUpdate(doc);
  const snapshot = {
    id: "linked",
    incarnation: generation,
    sequence: "1",
    revision: hash(update),
    update: Buffer.from(update).toString("base64url"),
    stateVector: Buffer.from(encodeStateVector(doc)).toString("base64url"),
  };
  doc.destroy();
  const { bodies } = downloadWire(
    { pinAccount: async () => ({ request: async () => ({ status: 200, data: snapshot }) }) } as never,
    { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: f.account.accountId },
    [],
    undefined,
    async (bytes) => hash(bytes),
  );
  const body = f.wire.bodies.get("document")!;
  const fetch = body.fetch;
  body.fetch = async (request) => {
    if (request.pageId === "linked") {
      f.calls.bodies.push(request.pageId);
      return bodies.get("document")!.fetch(request);
    }
    const result = await fetch(request);
    return request.pageId === "quote" ? { ...result, dependencies: ["linked"] } : result;
  };
  const manifest = f.wire.manifest;
  f.wire.manifest = async (request) => {
    const { pageId } = request;
    if (pageId === "file") {
      f.calls.manifests.push(pageId);
      const separate = content.subarray(0, -1);
      return [{ id: "file", hash: hash(separate), size: separate.length, reason: null }];
    }
    if (pageId !== "owner" && pageId !== "linked" && pageId !== "independent") return manifest(request);
    f.calls.manifests.push(pageId);
    return [pageId === "independent" ? independentAsset : linkedAsset];
  };
  return update;
}
