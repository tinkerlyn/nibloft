import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { pages, pageVisits } from "../../src/db/schema.js";
import { Client, inviteUser } from "../helpers.js";

export function ok(response: LightMyRequestResponse) {
  if (response.statusCode !== 200) throw new Error(response.body);
  return response.json();
}

export async function catalogMember(app: FastifyInstance, admin: Client, name: string) {
  return inviteUser(app, admin, { name, email: `${name.toLowerCase()}@example.com`, password: "catalog-password" });
}

export async function catalogGuest(app: FastifyInstance, admin: Client, shared: string) {
  const guest = new Client(app);
  const email = "guest@example.com";
  const { url } = ok(await admin.post(`/api/pages/${shared}/guests`, { email, role: "viewer" }));
  ok(await guest.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, { email, name: "Guest", password: "catalog-password" }));
  return guest;
}

export async function catalogSpace(admin: Client, name: string): Promise<string> {
  const { workspace } = ok(await admin.post("/api/workspaces", { name }));
  return workspace.id;
}

export async function catalogFixture(app: FastifyInstance, admin: Client) {
  const editor = await catalogMember(app, admin, "Editor");
  const commenter = await catalogMember(app, admin, "Commenter");
  const grouped = await catalogMember(app, admin, "Grouped");
  const team = await catalogSpace(admin, "Team");
  const outside = await catalogSpace(admin, "Outside");
  ok(await admin.patch(`/api/workspaces/${team}`, { icon: "🌊" }));
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: await editor.id(), role: "editor" }));
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: await commenter.id(), role: "commenter" }));
  const { group } = ok(await admin.post("/api/admin/groups", { name: "Readers" }));
  ok(await admin.put(`/api/admin/groups/${group.id}/members`, { userId: await grouped.id() }));
  ok(await admin.put(`/api/workspaces/${team}/groups`, { groupId: group.id, role: "viewer" }));

  const { pageId: home } = ok(await admin.get("/api/home"));
  const homeChild = await admin.createPage(ok(await admin.get("/api/account-space")).id, "Home child", home);
  const { pageId: inbox } = ok(await admin.get("/api/inbox"));
  const first = await admin.createPage(team, "First sibling");
  const second = await admin.createPage(team, "Second sibling");
  const database = ok(await admin.post("/api/databases", { workspaceId: team, parentId: first, title: "Data" })).database.id;
  const row = ok(await admin.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
  const rowChild = await admin.createPage(team, "Inside row", row);
  for (const pageType of ["file", "notebook", "whiteboard", "future-type"]) {
    app.db
      .insert(pages)
      .values({ id: `typed-${pageType}`, workspaceId: team, parentId: second, pageType, title: pageType })
      .run();
  }
  app.db.insert(pages).values({ id: "internal-block", workspaceId: team, parentId: first, kind: "block", title: "Hidden block" }).run();
  const trashed = await admin.createPage(team, "Trashed ancestor");
  const underTrash = await admin.createPage(team, "Trashed descendant", trashed);
  const hidden = await admin.createPage(outside, "Hidden ancestor");
  const shared = await admin.createPage(outside, "Shared from outside", hidden);
  const child = await admin.createPage(outside, "Shared child", shared);
  const childTwo = await admin.createPage(outside, "Shared second child", shared);
  const sharedTwo = await admin.createPage(outside, "Shared second root", hidden);
  const outsideDatabase = ok(await admin.post("/api/databases", { workspaceId: outside, parentId: hidden, title: "Hidden database" })).database.id;
  const sharedRow = ok(await admin.post(`/api/databases/${outsideDatabase}/rows`, { values: {} })).row.id;
  const guest = await catalogGuest(app, admin, shared);
  ok(await admin.put(`/api/pages/${shared}/group-shares`, { groupId: group.id, role: "commenter" }));
  ok(await admin.put(`/api/pages/${child}/group-shares`, { groupId: group.id, role: "editor" }));
  ok(await admin.put(`/api/pages/${sharedTwo}/group-shares`, { groupId: group.id, role: "viewer" }));
  ok(await admin.put(`/api/pages/${sharedTwo}/shares`, { userId: await grouped.id(), role: "editor" }));
  ok(await admin.put(`/api/pages/${sharedRow}/shares`, { userId: await grouped.id(), role: "viewer" }));
  ok(await admin.put(`/api/pages/${database}/shares`, { userId: await commenter.id(), role: "editor" }));
  ok(await admin.put(`/api/pages/${underTrash}/shares`, { userId: await guest.id(), role: "viewer" }));
  ok(await admin.delete(`/api/pages/${trashed}`));

  // Import-style sibling rank ties exercise the browser's stable secondary ordering in both sections.
  for (const id of [first, second, child, childTwo, shared, sharedTwo]) {
    app.db
      .update(pages)
      .set({ position: 0, createdAt: new Date(12345) })
      .where(eq(pages.id, id))
      .run();
  }
  app.db
    .update(pages)
    .set({ props: { private: "CELL_BODY_SENTINEL" } })
    .where(eq(pages.id, row))
    .run();
  ok(await admin.patch(`/api/pages/${first}`, { icon: "📚" }));
  ok(await admin.post("/api/workspaces/order", { workspaceIds: [outside, team] }));
  ok(await admin.put("/api/auth/me/sidebar", { hidden: ["capture", "shared", "plugin:reference"] }));
  ok(await admin.put("/api/inbox/target", { target: { pageId: database } }));
  for (const [browser, ids] of [
    [admin, [row, first]],
    [guest, [shared, child]],
    [grouped, [sharedTwo, child]],
  ] as const) {
    for (const id of ids) ok(await browser.put(`/api/favorites/${id}`, {}));
    ok(await browser.post("/api/favorites/order", { pageIds: [...ids].reverse() }));
    const userId = await browser.id();
    app.db
      .insert(pageVisits)
      .values(ids.map((pageId) => ({ userId, pageId, visitedAt: new Date(12345) })))
      .run();
  }
  return {
    editor,
    commenter,
    grouped,
    guest,
    team,
    outside,
    home,
    homeChild,
    inbox,
    first,
    second,
    database,
    row,
    rowChild,
    trashed,
    underTrash,
    hidden,
    shared,
    child,
    childTwo,
    sharedRow,
    outsideDatabase,
  };
}
