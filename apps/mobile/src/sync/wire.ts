import { mobileCatalogChangesSchema, mobileCatalogSnapshotSchema, mobileCommandResultsSchema, mobileCommandRevisionSchema } from "../reuse/contracts";
import type { ConnectionClient, RequestOptions } from "../connection/client";
import { mobileApiPrefix } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { timerRoutes } from "../plugins/timer/core/wire";
import { personalTransport } from "./personal/wire";
import type { SyncTransport } from "./types";
import type { MobileDeviceCommand } from "../reuse/contracts";

export function connectionTransport(connection: ConnectionClient, identity: AccountIdentity): SyncTransport {
  type Pinned = Awaited<ReturnType<ConnectionClient["pinAccount"]>>;
  let pin: { id: string; account: Pinned } | undefined;

  function pinned(session?: string) {
    if (!pin || (session && pin.id !== session)) throw new ConnectionError("cancelled");
    return pin.account;
  }

  async function request(account: Pinned, path: string, options?: RequestOptions): Promise<unknown> {
    const response = await account.request(mobileApiPrefix + path, { maxResponseBytes: 4 * 1024 * 1024, ...options });
    if (response.notModified || response.data === undefined) throw new ConnectionError("malformed");
    return response.data;
  }
  async function commands(
    input: { incarnation: string; commands: MobileDeviceCommand[] },
    session?: string,
    guard?: Pick<RequestOptions, "signal" | "beforeSend">,
  ) {
    return mobileCommandResultsSchema.parse(await request(pinned(session), "/commands", { ...guard, method: "POST", body: input }));
  }

  return {
    personal: personalTransport(
      (session, path, options) => request(pinned(session), path, options),
      () => {
        const operations = connection
          .getSnapshot()
          .profiles.find(({ profile }) => profile.issuer === identity.issuer && profile.instanceId === identity.instanceId)?.profile.descriptor
          .operations.personal;
        return {
          stream: !!(operations?.comments || operations?.tasks || operations?.reminders || operations?.notifications || operations?.timerSync),
          pages: !!operations?.commentPages,
          comments: !!operations?.comments,
          commentWrites: operations?.commentWrites === true && operations.comments === true && operations.commentPages === true,
          reminders: operations?.reminders,
          notifications: operations?.notifications,
          timer: operations && (operations.timer === true || operations.timerSync === true),
          timerSync: operations && operations.timerSync === true,
        };
      },
      () => connection.checkServerProfile(identity),
    ),
    async session() {
      const account = await connection.pinAccount(identity);
      const current = record(await request(account, "/sessions/current"));
      const id = record(current.session).id;
      if (record(current.user).id !== identity.userId || typeof id !== "string" || !id) throw new ConnectionError("identity_mismatch");
      pin = { id, account };
      return id;
    },
    async snapshot(cursor, session) {
      return mobileCatalogSnapshotSchema.parse(await request(pinned(session), "/catalog/snapshot" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")));
    },
    async changes(input, session) {
      return mobileCatalogChangesSchema.parse(await request(pinned(session), "/catalog/changes", { method: "POST", body: input }));
    },
    commands,
    sidebarCommands: commands,
    async timerCommand(input, session) {
      const operation = timerRoutes[input.command.type];
      return mobileCommandResultsSchema.parse(await request(pinned(session), "/personal/timer/" + operation, { method: "POST", body: input }));
    },
    async revisions(id, session) {
      const route = id === "preferences" ? "/account/preferences" : "/commands/revisions?id=" + encodeURIComponent(id);
      const target = mobileCommandRevisionSchema.parse(await request(pinned(session), route));
      if (target.id !== id) throw new ConnectionError("malformed");
      return target;
    },
  };
}
