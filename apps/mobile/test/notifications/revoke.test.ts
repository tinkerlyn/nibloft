import { expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import { pushSigningBytes, toBase64url } from "../../src/notifications/contract";
import { revokeAtRelay } from "../../src/notifications/revoke";
import type { PushRequest } from "../../src/notifications/protocol";

const { messages } = fixtures;
const response = (status: number, body: unknown) => ({ status, body: JSON.stringify(body), headers: {} });
const binding = { sender: messages.revoke.instanceHandle, installationId: messages.revoke.installationId };

it("signs a fresh nonce and runs the same cleanup after an uncertain revoke", async () => {
  const relay = vi
    .fn<PushRequest>()
    .mockResolvedValueOnce(response(200, messages.nonceIssued))
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce(response(200, messages.nonceIssued))
    .mockResolvedValueOnce(response(200, messages.revoked));
  const key = { read: async () => binding.installationId, sign: vi.fn(async () => "signed") };
  await expect(revokeAtRelay(relay, binding, key)).rejects.toThrow("network");
  expect(await revokeAtRelay(relay, binding, key)).toMatchObject({ revoked: true });
  expect(key.sign).toHaveBeenNthCalledWith(2, toBase64url(pushSigningBytes({ action: "app-revoke", body: messages.revoke })));
  expect(relay.mock.calls[1]).toEqual(relay.mock.calls[3]);
});

it("keeps a cleanup retry when a replacement key or malformed receipt cannot prove revocation", async () => {
  const relay = vi.fn<PushRequest>().mockResolvedValueOnce(response(200, messages.nonceIssued));
  const key = { read: vi.fn(async () => messages.intent.instanceHandle), sign: vi.fn(async () => "signed") };
  expect(await revokeAtRelay(relay, binding, key)).toMatchObject({ revoked: false });
  expect(key.sign).not.toHaveBeenCalled();
  key.read.mockResolvedValueOnce(binding.installationId);
  relay
    .mockResolvedValueOnce(response(200, messages.nonceIssued))
    .mockResolvedValueOnce({ status: 200, body: '{"status":"failed","status":"revoked"}', headers: {} });
  expect(await revokeAtRelay(relay, binding, key)).toMatchObject({ revoked: false });
});

it("does not sign a valid nonce in an HTTP failure and keeps the retry floor", async () => {
  const relay = vi.fn<PushRequest>().mockResolvedValueOnce(response(503, messages.nonceIssued));
  const key = { read: async () => binding.installationId, sign: vi.fn(async () => "signed") };
  expect(await revokeAtRelay(relay, binding, key)).toEqual({ revoked: false, retrySeconds: 30 });
  expect(key.sign).not.toHaveBeenCalled();
});

it("requires HTTP success before treating a revoke receipt as final", async () => {
  const relay = vi.fn<PushRequest>().mockResolvedValueOnce(response(200, messages.nonceIssued)).mockResolvedValueOnce(response(503, messages.revoked));
  const key = { read: async () => binding.installationId, sign: vi.fn(async () => "signed") };
  expect(await revokeAtRelay(relay, binding, key)).toEqual({ revoked: false, retrySeconds: 30 });
});
