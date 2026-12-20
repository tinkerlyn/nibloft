import { lostSidebarMembership } from "../account/profile/current";
import { supportsGallery } from "../gallery/creation";
import { coverPreparation } from "../page-actions/covers";
import { mobileLibraryLinksPageSchema } from "../reuse/discovery";
import { viewRevisionQuery } from "../database/view-config/command";
import {
  mobileCatalogChangesSchema,
  mobileCatalogRevisionsSchema,
  mobileCatalogSnapshotSchema,
  mobileCatalogTrashPage,
  mobileCommandResultsSchema,
  mobileCommandRevisionSchema,
  mobileCommandRevisionsBatchSchema,
  MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES,
} from "../reuse/contracts";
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
  const extended = () => operations()?.catalog?.lifecycleRevisions === true || operations()?.catalog?.coverRevisions === true;
  const operations = () =>
    connection.getSnapshot().profiles.find(({ profile }) => profile.issuer === identity.issuer && profile.instanceId === identity.instanceId)?.profile
      .descriptor.operations;
  // A failed probe leaves the old profile cached. Distrust only that
  // descriptor until a successful discovery (including a 304) replaces it.
  let unverified: ReturnType<typeof operations>;
  const supportsExactCellBases = () => {
    const current = operations();
    return current !== unverified && current?.commands?.exactCellBases === true;
  };

  async function commands(
    input: { incarnation: string; commands: MobileDeviceCommand[] },
    session?: string,
    guard?: Pick<RequestOptions, "signal" | "beforeSend">,
  ) {
    // Discovery may refresh while the connection waits for credentials.
    const exact = input.commands.some((command) => command.type === "row.setCells" && command.payload.exactBases);
    const beforeSend = () => {
      if (exact && !supportsExactCellBases()) throw new ConnectionError("update_server", { delivery: "unsent" });
      return guard?.beforeSend?.();
    };
    const result = await request(pinned(session), "/commands", { ...guard, method: "POST", body: input, beforeSend });
    if (input.commands[0]?.type !== "gallery.create" && input.commands[0]?.type !== "inbox.capture") return mobileCommandResultsSchema.parse(result);
    const parsed = mobileCommandResultsSchema.safeParse(result);
    if (!parsed.success) throw new ConnectionError("malformed");
    return parsed.data;
  }

  return {
    captureCommand: commands,
    async fileCreationEnabled(session, signal) {
      const result = await pinned(session).request("/api/capabilities", { signal });
      const types = record(record(result.notModified ? undefined : result.data).pageTypes).creatable;
      if (!Array.isArray(types)) throw new ConnectionError("malformed");
      return types.includes("file");
    },
    sendFilePage: (session, id, fields, file, signal) => pinned(session).postFilePage(id, fields, file, signal),
    libraryMetadata: () => operations()?.catalog?.libraryMetadata === true,
    libraryLinks: {
      supported: () => operations()?.library?.pageLinks === true,
      async page(cursor, session, signal) {
        return mobileLibraryLinksPageSchema.parse(
          await request(pinned(session), "/library/links", {
            method: "POST",
            body: { cursor },
            signal,
            skipCredentialRefresh: true,
            singleAttempt: true,
            maxResponseBytes: 128 * 1024,
          }),
        );
      },
    },
    sidebarProjection: () => operations()?.catalog?.sidebarExtras === true,
    supportsViewCommands: () => operations()?.commands?.views === true,
    async viewRevisions(target, session) {
      return mobileCommandRevisionSchema.parse(await request(pinned(session), viewRevisionQuery(target)));
    },
    supportsGallery: (nested) => supportsGallery(operations()?.commands, nested),
    async checkGalleryAccess(session, nested) {
      const profile = await connection.checkServerProfile(identity);
      if (!supportsGallery(profile.descriptor.operations.commands, nested)) return "gallery_unavailable";
      // Catalog paging may have taken time. Check this pinned authorization
      // again immediately before dispatch, including on an uncertain retry.
      const current = record(await request(pinned(session), "/sessions/current"));
      const user = record(current.user);
      if (user.id !== identity.userId || record(current.session).id !== session) throw new ConnectionError("identity_mismatch");
      if (user.role !== "admin" && user.role !== "member") {
        lostSidebarMembership(identity);
        return "no_permission";
      }
    },
    supportsPageAction: (capability) => operations()?.commands?.[capability] === true,
    lifecycleRevisions: () => operations()?.catalog?.lifecycleRevisions === true,
    coverRevisions: () => operations()?.catalog?.coverRevisions === true,
    prepareCover: (id, context, draft, file, signal, operationId) => coverPreparation(
      pinned(context.session),
      operations()?.assets?.coverUpload === true,
      operations()?.assets?.coverGallery === true,
      operations()?.assets?.coverReplay === true,
    )(id, context, draft, file, signal, operationId),
    supportsSidebarCommands: () => operations()?.commands?.sidebar === true,
    supportsPropertyCommands: () => operations()?.commands?.properties === true,
    supportsExactCellDependencies: () => operations()?.commands?.exactCellDependencies === true,
    supportsExactCellBases,
    async revalidateCellSupport() {
      try {
        await connection.checkServerProfile(identity);
        unverified = undefined;
      } catch (error) {
        unverified = operations();
        throw error;
      }
    },
    async propertyRevision(databaseId, id, session, signal, beforeSend) {
      const query = new URLSearchParams({ kind: "property", databaseId, id });
      const target = mobileCommandRevisionSchema.parse(await request(pinned(session), "/commands/revisions?" + query, { signal, beforeSend }));
      if (target.id !== id || !target.fields.property) throw new ConnectionError("malformed");
      return target;
    },
    personal: personalTransport(
      (session, path, options) => request(pinned(session), path, options),
      () => {
        const personal = operations()?.personal;
        return {
          stream: !!(personal?.comments || personal?.tasks || personal?.reminders || personal?.notifications || personal?.timerSync || personal?.savedSearches),
          pages: !!personal?.commentPages,
          comments: !!personal?.comments,
          commentWrites: personal?.commentWrites === true && personal.comments === true && personal.commentPages === true,
          tasks: personal?.tasks,
          taskSetDueDate: personal?.tasks === true && personal.taskSetDueDate === true,
          taskSetAssignees: personal?.tasks === true && personal.taskSetAssignees === true && personal.taskAssigneeDirectory === true,
          taskAssigneeDirectory: personal?.taskAssigneeDirectory === true,
          savedSearches: personal?.savedSearches,
          reminders: personal?.reminders,
          notifications: personal?.notifications,
          timer: personal && (personal.timer === true || personal.timerSync === true),
          timerSync: personal && personal.timerSync === true,
          timerTracking: personal?.timerSync === true && personal.timerTracking === true,
          timerLogRenewal: personal?.timerLogRenewal === true,
        };
      },
      () => connection.checkServerProfile(identity),
    ),
    async session(guard) {
      const account = await connection.pinAccount(identity);
      const current = record(await request(account, "/sessions/current", guard));
      const id = record(current.session).id;
      if (record(current.user).id !== identity.userId || typeof id !== "string" || !id) throw new ConnectionError("identity_mismatch");
      pin = { id, account };
      return id;
    },
    async snapshot(cursor, session, sidebarVersion, options) {
      const query = new URLSearchParams();
      if (cursor) query.set("cursor", cursor);
      if (sidebarVersion) query.set("sidebarVersion", String(sidebarVersion));
      if (options?.libraryMetadata) query.set("libraryMetadata", "1");
      const search = query.toString();
      return mobileCatalogSnapshotSchema.parse(await request(pinned(session), "/catalog/snapshot" + (search ? "?" + search : "")));
    },
    async catalogRevisions(ids, session) {
      return mobileCatalogRevisionsSchema.parse(await request(pinned(session), "/catalog/revisions", { method: "POST", body: { ids, ...(extended() && { extendedRevisions: true }) } }));
    },
    async trash(cursor, session) {
      const query = cursor ? "?cursor=" + encodeURIComponent(JSON.stringify(cursor)) : "";
      return mobileCatalogTrashPage.parse(await request(pinned(session), "/catalog/trash" + query));
    },
    async changes(input, session) {
      return mobileCatalogChangesSchema.parse(await request(pinned(session), "/catalog/changes", { method: "POST", body: { ...input, ...(extended() && { extendedRevisions: true }) } }));
    },
    commands,
    sidebarCommands: commands,
    async timerCommand(input, session) {
      const operation = timerRoutes[input.command.type];
      return mobileCommandResultsSchema.parse(await request(pinned(session), "/personal/timer/" + operation, { method: "POST", body: input }));
    },
    supportsRevisionsBatch: () => operations()?.commands?.revisionsBatch === true,
    async revisionsBatch(ids, session) {
      const reply = await request(pinned(session), "/commands/revisions/batch", {
        method: "POST",
        body: { items: ids.map((id) => ({ id })) },
        maxResponseBytes: MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES + 1024,
      });
      const parsed = mobileCommandRevisionsBatchSchema.safeParse(reply);
      if (!parsed.success) throw new ConnectionError("malformed");
      return parsed.data;
    },
    async revisions(id, session, field) {
      const route = id === "preferences" ? "/account/preferences" : "/commands/revisions?id=" + encodeURIComponent(id) + (field ? "&field=" + field : "");
      const target = mobileCommandRevisionSchema.parse(await request(pinned(session), route));
      if (target.id !== id) throw new ConnectionError("malformed");
      return target;
    },
  };
}
