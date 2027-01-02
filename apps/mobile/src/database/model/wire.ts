import { mobileRowActivitySchema } from "../../reuse/activity";
import { mobileCommandRevisionSchema } from "../../reuse/contracts";
import { numberingPreviewSchema, mobileDatabaseGroupsSchema, mobileDatabaseMembershipSchema, mobileDatabaseMembershipTag, mobileDatabasePeopleSchema, mobileDatabaseRowsSchema, mobileDatabaseSectionSchema } from "../../reuse/database";
import type { PresentationPreview } from "../../reuse/presentation";
import { presentationRevisionQuery } from "../presentation/command";
import { viewRevisionQuery } from "../view-config/command";
import { mobileApiPrefix, type ConnectionClient } from "../../connection/client";
import { ConnectionError, record } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { readDatabasePage } from "./selection";
import type { DatabaseTransport } from "./types";

const propertyRoute = (databaseId: string, propertyId: string) => `/api/databases/${encodeURIComponent(databaseId)}/properties/${encodeURIComponent(propertyId)}`;

function presentationPreview(data: unknown): PresentationPreview {
  const { columns } = record(data);
  if (!Array.isArray(columns)) throw new ConnectionError("malformed");
  return {
    columns: columns.map((column) => {
      const { propertyId, hidden, kept } = record(column);
      if (typeof propertyId !== "string" || typeof hidden !== "number" || typeof kept !== "number") throw new ConnectionError("malformed");
      return { propertyId, hidden, kept };
    }),
  };
}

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
    supportsMembership: () => operations()?.database?.membership === true,
    async membership({ databaseId, owner }, views, session, etag, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const query = new URLSearchParams({ databaseId });
      if (owner) {
        query.set("pageId", owner.pageId);
        query.set("blockId", owner.blockId);
      }
      query.set("views", views.join(","));
      // Eight views of at most 5,000 row IDs of at most 100 characters each, with their filters.
      const response = await pin.account.request(mobileApiPrefix + "/database/membership?" + query, {
        maxResponseBytes: 6 * 1024 * 1024,
        signal,
        ...(etag && { ifNoneMatch: etag }),
      });
      if (response.notModified) {
        if (!etag) throw new ConnectionError("malformed");
        return { notModified: true };
      }
      const membership = mobileDatabaseMembershipSchema.parse(response.data);
      // The reply must answer exactly the views asked for, in order.
      if (membership.views.length !== views.length || membership.views.some(({ id }, i) => id !== views[i])) throw new ConnectionError("malformed");
      const tag = mobileDatabaseMembershipTag(membership.views.map(({ revision }) => revision));
      if (response.etag !== undefined && response.etag !== tag) throw new ConnectionError("malformed");
      return membership;
    },
    supportsRowSearch: () => operations()?.database?.rowSearch === true,
    async rows(databaseId, text, session, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(mobileApiPrefix + "/database/rows?" + new URLSearchParams({ databaseId, q: text }), {
        maxResponseBytes: 256 * 1024,
        signal,
      });
      if (response.notModified) throw new ConnectionError("malformed");
      return mobileDatabaseRowsSchema.parse(response.data);
    },
    supportsGroups: () => operations()?.database?.groups === true,
    async groups({ databaseId, property, viewId, cursor, page, section }, session, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const query = new URLSearchParams({ databaseId, property, viewId, ...(cursor && { cursor }), ...(page && section && { page, section }) });
      // A hundred rows with their titles, and the ids of all others that a card links to.
      const response = await pin.account.request(mobileApiPrefix + "/database/groups?" + query, { maxResponseBytes: 4 * 1024 * 1024, signal });
      const groups = mobileDatabaseGroupsSchema.safeParse(response.notModified ? undefined : response.data);
      if (!groups.success) throw new ConnectionError("malformed");
      return groups.data;
    },
    supportsSections: () => operations()?.database?.sections === true,
    async section(ask, session, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(mobileApiPrefix + "/database/section?" + new URLSearchParams(ask), { maxResponseBytes: 1024 * 1024, signal });
      const section = mobileDatabaseSectionSchema.safeParse(response.notModified ? undefined : response.data);
      if (!section.success) throw new ConnectionError("malformed");
      return section.data;
    },
    supportsActivity: () => operations()?.database?.activity === true,
    async activity({ rowId, filter, cursor }, session, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const query = new URLSearchParams({ filter, ...(cursor && { cursor }) });
      // Fifty entries, each with up to all columns of the row and what they were.
      const response = await pin.account.request(`/api/pages/${encodeURIComponent(rowId)}/activity?${query}`, { maxResponseBytes: 4 * 1024 * 1024, signal });
      const page = mobileRowActivitySchema.safeParse(response.notModified ? undefined : response.data);
      if (!page.success) throw new ConnectionError("malformed");
      return page.data;
    },
    supportsRowPlace: () => operations()?.commands?.rowPlace === true,
    supportsRowTemplates: () => operations()?.commands?.rowTemplates === true,
    supportsManyRows: () => operations()?.commands?.manyRows === true,
    supportsLinkChanges: () => operations()?.commands?.linkChanges === true,
    supportsItemKeys: () => operations()?.database?.itemKeys === true,
    async numbering(databaseId, propertyId, numberBy, session, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(propertyRoute(databaseId, propertyId) + "/numbering" + (numberBy ? "?" + new URLSearchParams(numberBy) : ""), {
        maxResponseBytes: 1024 * 1024,
        signal,
      });
      const preview = numberingPreviewSchema.safeParse(response.notModified ? undefined : response.data);
      if (!preview.success) throw new ConnectionError("malformed");
      return preview.data;
    },
    async setMeaning(databaseId, propertyId, change, contentWrite, session) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled", { delivery: "unsent" });
      // All rows get their keys in one transaction.
      await pin.account.request(propertyRoute(databaseId, propertyId) + "/meaning", { method: "PUT", body: change, contentWrite, timeoutMs: 120_000 });
    },
    supportsStructure: () => operations()?.database?.structure === true,
    async setStructure(databaseId, change, contentWrite, session) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled", { delivery: "unsent" });
      // The links of all rows are checked and written in one transaction.
      await pin.account.request(`/api/databases/${encodeURIComponent(databaseId)}/structure`, { method: "PUT", body: change, contentWrite, timeoutMs: 120_000 });
    },
    async viewRevisions(target, session, signal, beforeSend) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(mobileApiPrefix + viewRevisionQuery(target), { maxResponseBytes: 256 * 1024, signal, beforeSend });
      if (response.notModified) throw new ConnectionError("malformed");
      return mobileCommandRevisionSchema.parse(response.data);
    },
    async presentationRevision(databaseId, session, signal, beforeSend) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(mobileApiPrefix + presentationRevisionQuery(databaseId), { maxResponseBytes: 64 * 1024, signal, beforeSend });
      if (response.notModified) throw new ConnectionError("malformed");
      return mobileCommandRevisionSchema.parse(response.data);
    },
    async presentationPreview(databaseId, document, session, signal) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const response = await pin.account.request(`/api/databases/${encodeURIComponent(databaseId)}/presentation/preview`, {
        method: "POST",
        body: { document },
        maxResponseBytes: 256 * 1024,
        signal,
      });
      return presentationPreview(response.notModified ? undefined : response.data);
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
    pinnedSession: () => (pin?.account.isCurrent() ? pin.session : undefined),
    async page({ databaseId, rowId, owner }, mode, session, cursor, signal, pendingCommands, beforeSend, proofs) {
      if (!pin || pin.session !== session) throw new ConnectionError("cancelled");
      const query = new URLSearchParams({ databaseId });
      if (rowId) query.set("rowId", rowId);
      if (owner) {
        query.set("pageId", owner.pageId);
        query.set("blockId", owner.blockId);
      }
      if (pendingCommands?.length) query.set("pendingCommands", pendingCommands.join(","));
      if (proofs) query.set("propertyRevisions", "1");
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
