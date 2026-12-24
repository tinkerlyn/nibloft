import { describe, expect, it } from "vitest";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import type { Replica } from "../../src/storage";
import type { ReplicaManager } from "../../src/storage/manager";

const identity = { canonicalOrigin: "https://notes.example.test", accountId: "user", instanceId: "instance" };

function recovery(initial: RecoveryIntent | null, manager: Partial<ReplicaManager> = {}) {
  let intent = initial;
  const flow = new AccountRecovery(manager as ReplicaManager, identity, {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  return { flow, intent: () => intent };
}

describe("a sign-out purge interrupted before it finished", () => {
  it("retires the credential that a restart left behind before the connection could", async () => {
    const { flow } = recovery({ reason: "sign_out", phase: "purge" });
    expect(await flow.credentialToRetire("online")).toBe(true);
    expect(await flow.credentialToRetire("offline")).toBe(true);
  });

  it("keeps a new sign-in after removing the replica failed once the account was seen signed out", async () => {
    const { flow, intent } = recovery(
      { reason: "sign_out", phase: "purge" },
      {
        open: async () => ({ write: async () => false }) as unknown as Replica,
        hasQuarantine: async () => false,
        delete: async () => {
          throw new Error("Injected replica removal failure");
        },
      },
    );
    expect(await flow.credentialToRetire("signed_out")).toBe(false);
    await expect(flow.finish()).rejects.toThrow("Injected replica removal failure");
    expect(intent()).toEqual({ reason: "sign_out", phase: "purge", credentialRetired: true });
    // The person signs in again before the purge is retried.
    expect(await flow.credentialToRetire("online")).toBe(false);
  });

  it("treats a session that ended on the server like a signed-out one", async () => {
    const { flow } = recovery({ reason: "session_revoked", phase: "purge" });
    expect(await flow.credentialToRetire("needs_sign_in")).toBe(false);
    expect(await flow.credentialToRetire("online")).toBe(false);
  });

  it("never signs out for other recovery phases", async () => {
    for (const phase of ["reauth", "choice", "confirm", "discard"] as const) {
      const { flow } = recovery({ reason: "sign_out", phase });
      expect(await flow.credentialToRetire("online")).toBe(false);
    }
    expect(await recovery(null).flow.credentialToRetire("online")).toBe(false);
  });
});
