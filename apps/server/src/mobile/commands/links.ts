import type { MobileCommandTarget, MobileLinkCommand } from "@nibloft/shared";
import { addPageLink, removePageLink } from "../../added-links.js";
import { HttpError } from "../../http.js";
import { previewAddress } from "../../link-preview.js";
import { addWebLink, removeWebLink, renameWebLink } from "../../web-links.js";
import { enqueueEffect } from "./effects.js";
import type { CommandContext } from "./handlers.js";
import { requireEmptyBase } from "./sidebar.js";

/**
 * The section "Links" of a page from a device, by the same functions as the browser's routes. Each command arrives maybe long
 * after it was made, so every right is asked for again, and one whose work is done already counts as applied.
 */
type LinkHandlers = {
  [K in MobileLinkCommand["type"]]: (ctx: CommandContext, command: Extract<MobileLinkCommand, { type: K }>) => MobileCommandTarget;
};

/** Says whose page it is before anything else, so that a page in the trash is told from one that isn't there. */
function editedPage(ctx: CommandContext, command: MobileLinkCommand) {
  requireEmptyBase(command.base);
  return ctx.revisions.currentPage(ctx.tx, command.payload.id, "editor").id;
}

/** The answer of a link command: which page, with no field to base a later change on. */
const done = ({ tx, revisions }: CommandContext, pageId: string) => revisions.snapshot(tx, pageId, []);

/** Runs it; a refusal with this code means that it is as the device wants it already. */
function already(code: string, run: () => void) {
  try {
    run();
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== code) throw error;
  }
}

const providersOf = (ctx: CommandContext) => ctx.request!.server.linkProviders;

export const linkHandlers: LinkHandlers = {
  "webLink.add": (ctx, command) => {
    const pageId = editedPage(ctx, command);
    const { linkId } = command.payload;
    const url = previewAddress(command.payload.url);
    // As in the browser: everybody who reads the page would get a name and password in it.
    url.username = url.password = "";
    // The same address is there: added here before, or by somebody else meanwhile.
    already("link_exists", () => {
      const { provider } = addWebLink(ctx.tx, providersOf(ctx), ctx.actor.userId, pageId, url, linkId);
      enqueueEffect(ctx.tx, ctx.actor, command.id, { type: "web_link_added", userId: ctx.actor.userId, linkId, url: url.href, provider });
    });
    return done(ctx, pageId);
  },
  "webLink.rename": (ctx, command) => {
    const pageId = editedPage(ctx, command);
    renameWebLink(ctx.tx, providersOf(ctx), ctx.actor.userId, pageId, command.payload.linkId, command.payload.title);
    return done(ctx, pageId);
  },
  "webLink.remove": (ctx, command) => {
    const pageId = editedPage(ctx, command);
    removeWebLink(ctx.tx, ctx.actor.userId, pageId, command.payload.linkId, { mayBeGone: true });
    return done(ctx, pageId);
  },
  "pageLink.add": (ctx, command) => {
    const pageId = editedPage(ctx, command);
    // Linked already, either way round: both pages show it.
    already("link_exists", () => void addPageLink(ctx.tx, ctx.actor.userId, pageId, command.payload.targetId));
    return done(ctx, pageId);
  },
  "pageLink.remove": (ctx, command) => {
    const pageId = editedPage(ctx, command);
    removePageLink(ctx.tx, ctx.actor.userId, pageId, command.payload.targetId, { mayBeGone: true });
    return done(ctx, pageId);
  },
};
