import { mobileCommandRevisionSchema } from "../../reuse/contracts";
import { mobileDatabasePeopleSchema } from "../../reuse/database";
import { viewRevisionQuery } from "../view-config/command";
import { mobileApiPrefix, type ConnectionClient } from "../../connection/client";
import { ConnectionError, record } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { readDatabasePage } from "./selection";
import type { DatabaseTransport } from "./types";

export function databaseTransport(connection: ConnectionClient, identity: AccountIdentity): DatabaseTransport {
  let pin: { session: string; account: Awaited<ReturnType<ConnectionClient["pinAccount"]>> } | undefined;
  const operations = () => connection.getSnapshot().profiles.find(({ profile }) =>
    profile.issuer === identity.issuer && profile.instanceId === identity.instanceId,
  )?.profile.descriptor.operations;
  const supported = () => operations()?.commands?.views === true;
  return {
    supportsViews: supported,
    supportsPeople: () => operations()?.database?.people === true,
    async people({ databaseId, rowId }, session, etag, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const query = new URLSearchParams({ databaseId });
      if (rowId) query.set("rowId", rowId);
      const response = await pin.account.request(mobileApiPrefix + "/database/people?" + query, {
        maxResponseBytes: 4 * 1024 * 1024,
        signal,
        ...(etag && { ifNoneMatch: `"${etag}"` }),
      });
      if (response.notModified) {
        if (!etag) throw new ConnectionError("malformed");
        return { notModified: true };
      }
      const directory = mobileDatabasePeopleSchema.parse(response.data);
      if (response.etag !== undefined && response.etag !== `"${directory.revision}"`) throw new ConnectionError("malformed");
      return directory;
    },
    async viewRevisions(target, session, signal, beforeSend) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(mobileApiPrefix + viewRevisionQuery(target), { maxResponseBytes: 256 * 1024, signal, beforeSend });
      if (response.notModified) throw new ConnectionError("malformed");
      return mobileCommandRevisionSchema.parse(response.data);
    },
    async session(signal, beforeSend) {
      const account = await connection.pinAccount(identity);
      const response = await account.request(mobileApiPrefix + "/sessions/current", { maxResponseBytes: 64 * 1024, signal, beforeSend });
      if (response.notModified) throw new ConnectionError("malformed");
      const { session, user } = record(response.data);
      const id = record(session).id;
      if (record(user).id !== identity.userId || typeof id !== "string" || !id) throw new ConnectionError("identity_mismatch");
      pin = { session: id, account };
      return id;
    },
    async page({ databaseId, rowId, owner }, mode, session, cursor, signal, pendingCommands, beforeSend) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const query = new URLSearchParams({ databaseId });
      if (rowId) query.set("rowId", rowId);
      if (owner) {
        query.set("pageId", owner.pageId);
        query.set("blockId", owner.blockId);
      }
      if (pendingCommands?.length) query.set("pendingCommands", pendingCommands.join(","));
      if (cursor) {
        query.set("generation", cursor.generation);
        query.set("position", cursor.position);
      }
      const response = await pin.account.request(mobileApiPrefix + "/database/" + mode + "?" + query, {
        maxResponseBytes: 600 * 1024,
        signal,
        beforeSend,
      });
      if (response.notModified) throw new ConnectionError("malformed");
      return readDatabasePage(response.data);
    },
  };
}
