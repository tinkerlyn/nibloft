import { lostSidebarMembership } from "../account/profile/current";
import { supportsGallery } from "../gallery/creation";
import { coverPreparation } from "../page-actions/covers";
import { mobileLibraryLinksPageSchema } from "../reuse/discovery";
import { presentationRevisionQuery } from "../database/presentation/command";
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
  MOBILE_STORAGE_LIMITED_COMMANDS_HEADER,
} from "../reuse/contracts";
import type { ConnectionClient, RequestOptions } from "../connection/client";
import { mobileApiPrefix } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { timerRoutes } from "../plugins/timer/core/wire";
import { checkStorageRetry, storageChanged } from "../policy/member-storage";
import { personalTransport } from "./personal/wire";
import type { SyncTransport } from "./types";
import type { MobileDeviceCommand, MobileNewRow } from "../reuse/contracts";

/** Commands that can add, free or move files between teams. A Files cell counts when it adds an uploaded file. */
const storageCommands: ReadonlySet<string> = new Set<MobileDeviceCommand["type"]>([
  "page.deletePermanently",
  "page.duplicate",
  "page.move",
  "page.setCover",
  "row.duplicate",
]);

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
  const trashedLinks = () => operations()?.commands?.linkChanges === true;
  const supportsFileCellUpload = () => {
    const current = operations();
    return current !== unverified && current?.assets?.fileCellUpload === true;
  };

  async function commands(
    input: { incarnation: string; commands: MobileDeviceCommand[]; newRows?: MobileNewRow[] },
    session?: string,
    guard?: Pick<RequestOptions, "signal" | "beforeSend">,
  ) {
    // Discovery may refresh while the connection waits for credentials.
    const exact = input.commands.some((command) => command.type === "row.setCells" && command.payload.exactBases);
    const fileUpload = input.commands.some((command) => command.type === "row.setCells" && command.payload.fileUploadId);
    const beforeSend = () => {
      if ((exact && !supportsExactCellBases()) || (fileUpload && !supportsFileCellUpload())) {
        throw new ConnectionError("update_server", { delivery: "unsent" });
      }
      return guard?.beforeSend?.();
    };
    let storageLimited: string | undefined;
    const result = await request(pinned(session), "/commands", {
      ...guard,
      method: "POST",
      body: input,
      beforeSend,
      ...(fileUpload && {
        observeResponseHeaders: (headers) => {
          storageLimited = headers[MOBILE_STORAGE_LIMITED_COMMANDS_HEADER];
        },
      }),
    }).finally(() => {
      // Outcomes don't say which limit refused a command, and a lost reply may still have applied it: only read again.
      if (fileUpload || input.commands.some(({ type }) => storageCommands.has(type))) storageChanged(identity);
    });
    if (input.commands[0]?.type !== "gallery.create" && input.commands[0]?.type !== "inbox.capture") {
      const body = mobileCommandResultsSchema.parse(result);
      return storageLimited ? { ...body, storageLimitedCommandIds: new Set(storageLimited.split(",").map((id) => id.trim())) } : body;
    }
    const parsed = mobileCommandResultsSchema.safeParse(result);
    if (!parsed.success) throw new ConnectionError("malformed");
    return parsed.data;
  }

  return {
    timerLogAccountId: identity.userId,
    captureCommand: commands,
    policyClock: connection.policyClock,
    bearerRevision: typeof connection.bearerRevision === "function" ? () => connection.bearerRevision(identity) : undefined,
    clientPolicy: (session, workspaceId, signal, observeOfflineDeadline) =>
      request(pinned(session), workspaceId === undefined ? "/account/policy" : "/workspaces/" + encodeURIComponent(workspaceId) + "/policy", {
        signal,
        observeOfflineDeadline,
        retryRead: false,
        timeoutMs: 3_000,
        maxResponseBytes: 16 * 1024,
      }),
    async fileCreationEnabled(session, signal) {
      const result = await pinned(session).request("/api/capabilities", { signal });
      const types = record(record(result.notModified ? undefined : result.data).pageTypes).creatable;
      if (!Array.isArray(types)) throw new ConnectionError("malformed");
      return types.includes("file");
    },
    sendFilePage: (session, id, fields, file, signal, check) =>
      pinned(session).postFilePage(id, fields, file, signal, check).finally(() => storageChanged(identity)),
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
    async presentationRevision(databaseId, session) {
      return mobileCommandRevisionSchema.parse(await request(pinned(session), presentationRevisionQuery(databaseId)));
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
    prepareCover: (id, context, draft, file, signal, operationId, beforeSend) => coverPreparation(
      pinned(context.session),
      operations()?.assets?.coverUpload === true,
      operations()?.assets?.coverGallery === true,
      operations()?.assets?.coverReplay === true,
    )(id, context, draft, file, signal, operationId, beforeSend).finally(() => storageChanged(identity)),
    checkStorage: (workspaceId) => checkStorageRetry(connection, identity, workspaceId),
    supportsSidebarCommands: () => operations()?.commands?.sidebar === true,
    supportsPropertyCommands: () => operations()?.commands?.properties === true,
    supportsExactCellDependencies: () => operations()?.commands?.exactCellDependencies === true,
    supportsExactCellBases,
    supportsFileCellUpload,
    supportsRowPlace: () => operations()?.commands?.rowPlace === true,
    supportsLinkChanges: () => operations()?.commands?.linkChanges === true,
    supportsLinkCommands: () => operations()?.commands?.links === true,
    supportsManyRows: () => operations()?.commands?.manyRows === true,
    supportsRowTemplates: () => operations()?.commands?.rowTemplates === true,
    async revalidateCellSupport() {
      try {
        await connection.checkServerProfile(identity);
        unverified = undefined;
      } catch (error) {
        unverified = operations();
        throw error;
      }
    },
    async propertyRevision(databaseId, id, session) {
      const order = id === databaseId;
      const query = new URLSearchParams(order ? { kind: "propertyOrder", id } : { kind: "property", databaseId, id });
      const target = mobileCommandRevisionSchema.parse(await request(pinned(session), "/commands/revisions?" + query));
      if (target.id !== id || !target.fields[order ? "order" : "property"]) throw new ConnectionError("malformed");
      return target;
    },
    personal: personalTransport(
      (session, path, options) => request(pinned(session), path, options),
      () => {
        const personal = operations()?.personal;
        return {
          stream: !!(personal?.comments || personal?.tasks || personal?.reminders || personal?.notifications || personal?.timerSync || personal?.savedSearches || personal?.notices),
          pages: !!personal?.commentPages,
          comments: !!personal?.comments,
          commentWrites: personal?.commentWrites === true && personal.comments === true && personal.commentPages === true,
          commentFormats: personal?.commentFormats === true && personal.comments === true && personal.commentPages === true,
          commentReactions: personal?.commentReactions === true && personal.comments === true && personal.commentPages === true,
          commentFiles: personal?.commentFiles === true && personal.commentPages === true,
          commentFileWrites: personal?.commentFileWrites === true && personal.commentWrites === true && personal.commentFiles === true && personal.commentPages === true,
          tasks: personal?.tasks,
          taskSetDueDate: personal?.tasks === true && personal.taskSetDueDate === true,
          taskSetAssignees: personal?.tasks === true && personal.taskSetAssignees === true && personal.taskAssigneeDirectory === true,
          taskAssigneeDirectory: personal?.taskAssigneeDirectory === true,
          savedSearches: personal?.savedSearches,
          notices: personal?.notices === true,
          watchedViews: personal?.watchedViews === true,
          reminders: personal?.reminders,
          notifications: personal?.notifications,
          timer: personal && (personal.timer === true || personal.timerSync === true),
          timerSync: personal && personal.timerSync === true,
          timerTracking: personal?.timerSync === true && personal.timerTracking === true,
          timerLogRenewal: personal?.timerLogRenewal === true,
          timerLogDestination: personal?.timerLogDestination === true,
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
    async timerCommand(input, session, guard) {
      const operation = timerRoutes[input.command.type];
      const bound = input.command.type === "timer.log" && input.command.payload.input.destination !== undefined;
      const verifyCapability = () => {
        if (bound && operations()?.personal?.timerLogDestination !== true) throw new ConnectionError("update_server", { delivery: "unsent" });
      };
      const beforeSend = Object.assign(() => {
        verifyCapability();
        return guard?.beforeSend?.();
      }, {
        checkAtDispatch: () => {
          verifyCapability();
          guard?.beforeSend?.checkAtDispatch?.();
        },
      });
      return mobileCommandResultsSchema.parse(await request(pinned(session), "/personal/timer/" + operation, { method: "POST", body: input, beforeSend }));
    },
    supportsRevisionsBatch: () => operations()?.commands?.revisionsBatch === true,
    async revisionsBatch(ids, session) {
      const reply = await request(pinned(session), "/commands/revisions/batch", {
        method: "POST",
        body: { items: ids.map((id) => ({ id })), ...(trashedLinks() && { trashedLinks: true }) },
        maxResponseBytes: MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES + 1024,
      });
      const parsed = mobileCommandRevisionsBatchSchema.safeParse(reply);
      if (!parsed.success) throw new ConnectionError("malformed");
      return parsed.data;
    },
    async revisions(id, session, field) {
      const route = id === "preferences" ? "/account/preferences" : "/commands/revisions?id=" + encodeURIComponent(id) + (field ? "&field=" + field : trashedLinks() ? "&trashedLinks=1" : "");
      const target = mobileCommandRevisionSchema.safeParse(await request(pinned(session), route));
      if (!target.success || target.data.id !== id) throw new ConnectionError("malformed");
      return target.data;
    },
  };
}
