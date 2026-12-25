// Makes the database in release-v0.2.0/ with the released server itself, through its own API. Kept to show what is in it and
// to make the one of a later release. In a checkout of v0.2.0, copy this file to apps/server/test/fixtures/release.test.ts and
// run `RELEASE_FIXTURE=/path/to/release-v0.2.0 pnpm vitest run fixtures/release.test` in apps/server. Every name and secret is made up.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { MobileLibraryLinksPage, MobilePersonalPage } from "@nibloft/shared";
import { bytesToBase64, encodeStroke } from "@nibloft/surface";
import type { LightMyRequestResponse } from "fastify";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { makeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { buildApp } from "../../src/app.js";
import { currentStep, totpCode } from "../../src/auth/totp.js";
import { writeContent, type ProseMirrorNode } from "../../src/collab.js";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { recordSnapshot } from "../../src/history.js";
import { s256 } from "../../src/oauth.js";
import { pages } from "../../src/db/schema.js";
import { Client, inviteUser, setupAdmin } from "../helpers.js";
import { fingerprint } from "../mobile-personal-test-helpers.js";
import { bearer, signInDevice } from "../mobile-session-helpers.js";
import { startFakeOidc } from "../oidc-fake.js";
import { FakeAuthenticator } from "./fake-authenticator.js";
import { snapshot } from "./mobile-changes.js";

const output = process.env.RELEASE_FIXTURE!;
const PASSWORD = "fixture-password";
const mobile = "/api/mobile/v1";

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, `${response.raw.req.method} ${response.raw.req.url} ${response.body}`).toBeLessThan(300);
  return response.json();
}
const text = (value: string): ProseMirrorNode => ({ type: "text", text: value });
const paragraph = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "paragraph", content });
const doc = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content });
function multipart(name: string, type: string, bytes: Buffer, fields: Record<string, string> = {}) {
  const boundary = "nibloft-release-fixture";
  const parts = Object.entries(fields).map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`;
  return [
    Buffer.concat([Buffer.from(parts.join("") + head), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    { "content-type": `multipart/form-data; boundary=${boundary}` },
  ] as const;
}

it("writes the release fixture", { timeout: 600_000 }, async () => {
  const dataDir = makeTestTempDir("nibloft-release-");
  const config = loadConfig({
    APP_SECRET: "release-fixture-secret",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const mails: { to: string; text: string }[] = [];
  const app = await buildApp({ db: openDb(path.join(dataDir, "nibloft.db")), config, mailSender: async (mail) => void mails.push(mail) });
  const idp = await startFakeOidc();
  const anon = new Client(app);

  // People
  const admin = await setupAdmin(app);
  const join = (name: string) => inviteUser(app, admin, { name, email: `${name.toLowerCase()}@example.test`, password: PASSWORD, locale: "en" });
  const alice = await join("Alice");
  const editor = await join("Editor");
  const reader = await join("Reader");
  const linked = await join("Linked");
  const former = await join("Former");
  const disabled = await join("Disabled");
  const leaver = await join("Leaver");
  const id = Object.fromEntries(
    await Promise.all(
      Object.entries({ admin, alice, editor, reader, linked, former, disabled, leaver }).map(async ([name, client]) => [name, await client.id()]),
    ),
  ) as Record<string, string>;
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  ok(
    await admin.put("/api/admin/mail", {
      provider: "smtp",
      from: "nibloft@example.test",
      smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" },
    }),
  );

  // Spaces: one the admin and Alice own together, one its maker left, one whose maker's account is gone, one of a disabled owner.
  const space = async (client: Client, name: string) => ok(await client.post("/api/workspaces", { name })).workspace.id as string;
  const member = async (client: Client, workspace: string, userId: string, role: string) =>
    ok(await client.put(`/api/workspaces/${workspace}/members`, { userId, role }));
  const team = await space(admin, "Team");
  await member(admin, team, id.alice!, "owner");
  await member(admin, team, id.editor!, "editor");
  await member(admin, team, id.linked!, "commenter");
  await member(admin, team, id.disabled!, "editor");
  const { group } = ok(await admin.post("/api/admin/groups", { name: "Readers" }));
  ok(await admin.put(`/api/admin/groups/${group.id}/members`, { userId: id.reader }));
  ok(await admin.put(`/api/workspaces/${team}/groups`, { groupId: group.id, role: "viewer" }));
  const left = await space(leaver, "Left by its maker");
  await member(leaver, left, id.alice!, "owner");
  const orphan = await space(former, "Maker deleted");
  await member(former, orphan, id.alice!, "owner");
  await member(former, orphan, id.editor!, "owner");
  const held = await space(disabled, "Owner disabled");
  await member(disabled, held, id.alice!, "viewer");
  const secret = await space(admin, "Private");
  const starter = await alice.personalWorkspace();
  const adminStarter = await admin.personalWorkspace();
  const spaces = { team, left, orphan, held, secret, starter, adminStarter };

  // Pages of every type
  const plan = await admin.createPage(team, "Plan");
  const child = await editor.createPage(team, "Plan details", plan);
  const mention = (pageId: string): ProseMirrorNode => ({ type: "pageMention", attrs: { pageId } });
  ok(await admin.put(`/api/pages/${plan}/content`, { content: doc(paragraph(text("First draft"))) }));
  recordSnapshot(app.db, plan, { content: doc(paragraph(text("First draft"))), authors: [id.admin!], force: true });
  const synced = ok(await admin.post(`/api/pages/${plan}/synced-blocks`, { content: [paragraph(text("Shared by two pages"))] })).id as string;
  const sharedBlock = { type: "syncedBlock", attrs: { sourceId: synced } };
  const task = { type: "taskItem", attrs: { blockId: "task-1", checked: false }, content: [paragraph(text("Book the room"))] };
  const reminder = { type: "dateMention", attrs: { id: "due", date: "2030-01-10", remindAt: "2030-01-10T12:00:00.000Z", remindUser: id.alice, reminder: 0 } };
  const person = { type: "userMention", attrs: { id: "mention-1", userId: id.alice, name: "Alice" } };
  await writeContent(
    app.collab,
    app.db,
    plan,
    doc(paragraph(text("Final version, see "), mention(child)), sharedBlock, { type: "taskList", content: [task] }, paragraph(reminder), paragraph(person)),
  );
  await writeContent(app.collab, app.db, child, doc(paragraph(text("Details for "), mention(plan)), sharedBlock));
  const own = await alice.createPage(starter, "Alice's notes");
  ok(await alice.put(`/api/pages/${own}/content`, { markdown: "Only for *Alice*" }));
  const ownLeaver = await leaver.createPage(left, "Written before leaving");
  const ownFormer = await former.createPage(orphan, "Written by a deleted account");
  const ownHeld = await disabled.createPage(held, "Of a disabled owner");
  const confidential = await admin.createPage(secret, "Confidential");
  const shared = await admin.createPage(secret, "Shared alone", confidential);
  const locked = await admin.createPage(team, "Locked");
  ok(await admin.patch(`/api/pages/${locked}`, { locked: true, icon: "🔒" }));
  const template = await admin.createPage(team, "Template");
  ok(await admin.patch(`/api/pages/${template}`, { template: true }));
  const trashed = await admin.createPage(team, "In the trash");
  ok(await admin.delete(`/api/pages/${trashed}`));
  const removed = await admin.createPage(team, "Deleted for good");
  ok(await admin.delete(`/api/pages/${removed}`));
  ok(await admin.delete(`/api/pages/${removed}/permanent`));

  // Databases, with a two-way relation, an automation and a repeating template
  const database = async (title: string) => ok(await admin.post("/api/databases", { workspaceId: team, title })).database.id as string;
  const suppliers = await database("Suppliers");
  const invoices = await database("Invoices");
  const property = async (databaseId: string, body: object) => ok(await admin.post(`/api/databases/${databaseId}/properties`, body)).property.id as string;
  const amount = await property(invoices, { name: "Amount", type: "currency" });
  const files = await property(invoices, { name: "Files", type: "file" });
  const relation = await property(invoices, { name: "Supplier", type: "relation", config: { databaseId: suppliers }, twoWay: true });
  const row = async (databaseId: string, title: string, values: object = {}) => {
    const made = ok(await admin.post(`/api/databases/${databaseId}/rows`, { values })).row.id as string;
    ok(await admin.patch(`/api/pages/${made}`, { title }));
    return made;
  };
  const supplier = await row(suppliers, "Power company");
  const invoice = await row(invoices, "January", { [amount]: 42.5, [relation]: [supplier] });
  ok(await admin.post(`/api/databases/${invoices}/views`, { name: "Board", type: "gallery" }));
  ok(
    await admin.post(`/api/databases/${invoices}/automations`, {
      enabled: false,
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [amount]: "1" } }],
    }),
  );
  ok(
    await admin.put(`/api/pages/${template}/recurrence`, {
      frequency: "monthly",
      interval: 1,
      weekdays: [],
      monthDay: 1,
      time: "08:00",
      timeZone: "Europe/Paris",
      startDate: "2030-01-01",
      parentId: plan,
      dateProperty: null,
      enabled: true,
    }),
  );

  // Files, drawings, reading and comments
  const note = Buffer.from("A plain attachment, 37 bytes in all.\n");
  const attachment = ok(await admin.post(`/api/pages/${plan}/attachments`, ...multipart("note.txt", "text/plain", note))).attachment.id as string;
  const rowFile = ok(await admin.post(`/api/pages/${invoice}/attachments`, ...multipart("receipt.txt", "text/plain", Buffer.from("Receipt")))).attachment
    .id as string;
  ok(await admin.patch(`/api/databases/${invoices}/rows/${invoice}`, { values: { [files]: [{ id: rowFile, name: "receipt.txt" }] } }));
  const pdf = fs.readFileSync(path.join(import.meta.dirname, "rent.pdf"));
  const [pdfBody, pdfHeaders] = multipart("rent.pdf", "application/pdf", pdf, { workspaceId: team, title: "Rent" });
  const filePage = ok(await alice.post("/api/file-pages", pdfBody, { ...pdfHeaders, "idempotency-key": "release-file-page" })).page.id as string;
  const original = app.db.$client.prepare("SELECT id FROM attachments WHERE page_id = ?").pluck().get(filePage) as string;
  ok(await alice.put(`/api/attachments/${original}/reading-state`, { page: 0, offset: 0.5 }));
  ok(
    await alice.put(`/api/attachments/${original}/annotations/${randomUUID()}`, {
      kind: "note",
      color: "blue",
      anchor: { v: 1, pages: [{ page: 0, point: [0.9, 0.1] }], symbol: "question" },
      comment: "Check",
    }),
  );
  const stroke = bytesToBase64(
    encodeStroke({
      ink: "pen",
      width: 3,
      color: "default",
      blend: "normal",
      t0: 0,
      points: [
        { x: 2, y: 1, w: 3, dt: 0 },
        { x: 7, y: 5, w: 2, dt: 15 },
      ],
    }),
  );
  const surface = async (pageType: string, title: string) => {
    const page = ok(await admin.post("/api/pages", { workspaceId: team, pageType, title })).page.id as string;
    const manifest = ok(await admin.get(`/api/pages/${page}/surface`));
    const scopeId = manifest.scopes[0].id as string;
    const mutation = { op: "create", item: { id: randomUUID(), scopeId, type: "stroke", order: "a0", payload: { data: stroke } } };
    ok(
      await admin.post(`/api/pages/${page}/surface/ops`, {
        operations: [{ opId: randomUUID(), ...manifest.epoch, baseSeq: manifest.seq, mutations: [mutation] }],
      }),
    );
    return { page, scopeId };
  };
  const notebook = await surface("notebook", "Sketches");
  const whiteboard = await surface("whiteboard", "Ideas");
  const { thread } = ok(await alice.post(`/api/pages/${plan}/comments`, { body: `<@${id.admin}> looks good` }));
  ok(await admin.post(`/api/comments/threads/${thread.id}/replies`, { body: "Thanks" }));
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  ok(await alice.post("/api/auth/me/avatar", ...multipart("me.png", "image/png", image)));
  ok(await alice.post("/api/icons", ...multipart("icon.png", "image/png", image)));

  // Sharing: a guest, a group on one page, public links and a public form
  const guestMail = "guest@example.test";
  const guestInvite = ok(await admin.post(`/api/pages/${shared}/guests`, { email: guestMail, role: "commenter" }));
  const guest = new Client(app);
  ok(
    await guest.post(`/api/invitations/${guestInvite.url.split("/invite/")[1]}/accept`, { email: guestMail, name: "Guest", password: PASSWORD, locale: "en" }),
  );
  ok(await admin.put(`/api/pages/${shared}/group-shares`, { groupId: group.id, role: "editor" }));
  ok(await admin.put(`/api/pages/${confidential}/shares`, { userId: id.linked, role: "viewer" }));
  const open = ok(await admin.put(`/api/pages/${plan}/public-link`, { includeSubpages: true })).link.token as string;
  const guarded = ok(await admin.put(`/api/pages/${invoices}/public-link`, { password: "link-password" })).link.token as string;
  const button = {
    label: "Suggest",
    form: { title: "A supplier?", fields: [{ id: "f1", label: "Name", type: "text", required: true }] },
    steps: [{ type: "create_page", parentId: plan, title: "{{form.Name}}" }],
  };
  const formPage = await admin.createPage(team, "Form");
  const title = ok(await admin.get(`/api/databases/${suppliers}`)).database.properties[0].id as string;
  const publish = { ...button, steps: [{ type: "add_row", databaseId: suppliers, values: { [title]: "{{form.Name}}" } }] };
  ok(await admin.put(`/api/pages/${formPage}/content`, { content: doc({ type: "buttonBlock", attrs: { id: "form-1", config: publish } }) }));
  const form = ok(await admin.put("/api/buttons/public-link", { pageId: formPage, blockId: "form-1", publish })).link.token as string;
  const calendar = { type: "calendarBlock", attrs: { id: "cal-1", sources: [{ databaseId: invoices, propertyId: null, color: "blue" }] } };
  const agenda = await alice.createPage(starter, "Agenda");
  ok(await alice.put(`/api/pages/${agenda}/content`, { content: doc(calendar) }));
  const feed = ok(await alice.post(`/api/calendar-feeds/${agenda}/cal-1`)).feed.url as string;

  // Each person's own things
  ok(await alice.put(`/api/favorites/${plan}`, {}));
  ok(await alice.post("/api/search/saved", { name: "Late", query: "late", filters: {} }));
  ok(await alice.post("/api/reminders/push-subscriptions", { endpoint: "https://push.example.test/alice", keys: { p256dh: "k", auth: "a" } }));
  ok(await alice.put("/api/auth/me/sidebar", { hidden: ["capture"] }));
  ok(await alice.put("/api/inbox/target", { target: { pageId: own } }));

  // Sign-ins: an SSO link, a passkey, a second factor, API tokens and an app connected with OAuth
  ok(await admin.put("/api/admin/sso", { label: "Provider", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, linkByEmail: true }));
  ok(await admin.patch(`/api/admin/users/${id.linked}`, { email: "linked@example.test" }));
  const ssoLogin = async () => {
    const start = await app.inject({ method: "GET", url: "/api/auth/sso/start" });
    const state = start.cookies.find(({ name }) => name === "nibloft_sso")!;
    const back = idp.authorize(start.headers.location as string, { sub: "linked-subject", email: "linked@example.test", email_verified: true, name: "Linked" });
    const answer = await app.inject({ method: "GET", url: `/api/auth/sso/callback?${back}`, headers: { cookie: `nibloft_sso=${state.value}` } });
    linked.cookie = `nibloft_session=${answer.cookies.find(({ name }) => name === "nibloft_session")!.value}`;
  };
  await ssoLogin();
  expect(app.db.$client.prepare("SELECT sso_subject FROM users WHERE id = ?").pluck().get(id.linked)).toBeTruthy();
  const key = new FakeAuthenticator();
  const { options } = ok(await editor.post("/api/auth/passkeys/options", { password: PASSWORD }));
  ok(await editor.post("/api/auth/passkeys", { name: "Laptop", response: key.create(options) }));
  const { secret: totp } = ok(await leaver.post("/api/auth/2fa/setup", { password: PASSWORD }));
  ok(await leaver.post("/api/auth/2fa/enable", { code: totpCode(totp, currentStep()) }));
  const redirect = "https://app.example.test/callback";
  const clientId = ok(await anon.post("/api/oauth/register", { client_name: "Assistant", redirect_uris: [redirect] })).client_id as string;
  const verifier = "~a.".repeat(15);
  const consent = { clientId, redirectUri: redirect, codeChallenge: s256(verifier), state: "s", workspaceIds: [starter], readOnly: false };
  const code = new URL(ok(await alice.post("/api/oauth/authorize", consent)).redirectUrl).searchParams.get("code");
  const oauth = ok(
    await anon.post("/api/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirect, code_verifier: verifier }),
  );
  const token = async (readOnly: boolean, workspaceIds: string[]) =>
    ok(await admin.post("/api/tokens", { name: "Script", workspaceIds, readOnly, expiresInDays: null })).token as string;
  const tokens = { write: await token(false, [team]), read: await token(true, [secret]) };

  // Pending: two invitations, a password reset and a changed address
  const invitation = ok(await admin.post("/api/admin/invitations", { email: "new@example.test" })).url.split("/invite/")[1] as string;
  const guestInvitation = ok(await admin.post(`/api/pages/${plan}/guests`, { email: "later@example.test", role: "viewer" })).url.split("/invite/")[1] as string;
  ok(await anon.post("/api/auth/forgot", { email: "reader@example.test" }));
  ok(await alice.patch("/api/auth/me", { email: "alice-new@example.test", currentPassword: PASSWORD }));
  await expect.poll(() => mails.filter(({ to }) => to === "reader@example.test" || to === "alice-new@example.test").length).toBe(2);
  const mailed = (to: string, route: string) => mails.find((mail) => mail.to === to)!.text.match(new RegExp(`/${route}[/#?=a-z]*?([\\w-]{20,})`))![1]!;
  const reset = mailed("reader@example.test", "reset");
  const confirmation = mailed("alice-new@example.test", "confirm-email");

  // iPads, each with a state of its own to continue from
  const devices: Record<string, unknown> = {};
  for (const [name, browser] of Object.entries({ admin, alice, reader, guest })) {
    const tokens = await signInDevice(anon, browser);
    const auth = bearer(tokens.access_token);
    const catalog = await snapshot(anon, auth);
    let personal: MobilePersonalPage = ok(await anon.post(`${mobile}/personal/snapshot`, { limit: 100 }, auth));
    const frames = [...personal.changes];
    while (personal.more) {
      personal = ok(await anon.post(`${mobile}/personal/snapshot`, { cursor: personal.cursor, limit: 100 }, auth));
      frames.push(...personal.changes);
    }
    const baseline = fingerprint(frames.flatMap((change) => (change.op === "upsert" ? [change.frame] : [])));
    let links: MobileLibraryLinksPage = ok(await anon.post(`${mobile}/library/links`, { limit: 100 }, auth));
    while (links.more) links = ok(await anon.post(`${mobile}/library/links`, { cursor: links.cursor, limit: 100 }, auth));
    devices[name] = { tokens, catalog, personal: { cursor: personal.cursor, baseline }, links: links.cursor };
  }
  const adminAuth = bearer((devices.admin as { tokens: { access_token: string } }).tokens.access_token);
  const document = ok(await anon.request("GET", `${mobile}/documents/snapshot?id=${plan}`, undefined, adminAuth));
  const { incarnation } = ok(await anon.request("GET", `${mobile}/catalog/snapshot`, undefined, adminAuth)).watermark;
  const typed = new Y.Doc();
  Y.applyUpdate(typed, Buffer.from(document.update, "base64url"));
  let rows = ok(await anon.request("GET", `${mobile}/database/projection?databaseId=${invoices}`, undefined, adminAuth));
  while (rows.more)
    rows = ok(
      await anon.request(
        "GET",
        `${mobile}/database/projection?${new URLSearchParams({ databaseId: invoices, generation: rows.cursor.generation, position: rows.cursor.position })}`,
        undefined,
        adminAuth,
      ),
    );
  const command = { id: uuidv7(), type: "page.rename", payload: { id: child, title: "Renamed on the iPad" }, base: {}, dependsOn: [] };
  const revision = ok(await anon.request("GET", `${mobile}/commands/revisions?id=${child}`, undefined, adminAuth));
  const commands = { incarnation, commands: [{ ...command, base: { title: revision.fields.title.revision } }] };
  const commandOutcome = ok(await anon.post(`${mobile}/commands`, commands, adminAuth));
  const [coverBody, coverHeaders] = multipart("cover.png", "image/png", image);
  const cover = ok(await anon.post(`${mobile}/covers/upload?pageId=${child}&incarnation=${incarnation}`, coverBody, { ...adminAuth, ...coverHeaders }))
    .cover as string;
  const logs = await database("Work log");
  const when = await property(logs, { name: "When", type: "date", config: { includeTime: true } });
  ok(await admin.put("/api/plugins/timer/trackers/work", { name: "Work", databaseId: logs, whenProperty: when }));
  const logId = uuidv7();
  const run = { trackerId: "work", mode: "stopwatch", start: "2026-12-08T09:00", end: "2026-12-08T09:25", focusMs: 1_500_000 };
  const timerLog = { incarnation, command: { id: logId, type: "timer.log", payload: { id: logId, input: run }, base: {}, dependsOn: [] } };
  const timerOutcome = ok(await anon.post(`${mobile}/personal/timer/log`, timerLog, adminAuth));
  expect(timerOutcome.outcomes[0].outcome).toBe("applied");

  // Last, the people who are gone
  ok(await leaver.delete(`/api/workspaces/${left}/members/${id.leaver}`));
  ok(await former.request("DELETE", "/api/auth/me", { password: PASSWORD }));
  ok(await admin.patch(`/api/admin/users/${id.disabled}`, { disabled: true }));

  // What each of them can open, as this release answers
  await app.close();
  app.db.$client.close();
  const db = openDb(path.join(dataDir, "nibloft.db"));
  const again = await buildApp({ db, config, mailSender: async () => undefined });
  const cookies = Object.fromEntries(
    Object.entries({ admin, alice, editor, reader, linked, disabled, leaver, guest }).map(([name, client]) => [name, client.cookie]),
  );
  const allPages = db
    .select({ id: pages.id })
    .from(pages)
    .all()
    .map((page) => page.id);
  const access: Record<string, unknown> = {};
  for (const [name, cookie] of Object.entries(cookies)) {
    const client = new Client(again);
    client.cookie = cookie;
    const spaceList = await client.get("/api/workspaces");
    const roles: Record<string, string | number> = {};
    for (const page of allPages) {
      const answer = await client.get(`/api/pages/${page}`);
      roles[page] = answer.statusCode === 200 ? answer.json().page.role : answer.statusCode;
    }
    access[name] = {
      spaces:
        spaceList.statusCode === 200 ? spaceList.json().workspaces.map((space: { id: string; role: string }) => [space.id, space.role]) : spaceList.statusCode,
      pages: roles,
    };
  }
  const pagesMade = {
    plan,
    child,
    own,
    ownLeaver,
    ownFormer,
    ownHeld,
    confidential,
    shared,
    locked,
    template,
    trashed,
    suppliers,
    invoices,
    supplier,
    invoice,
    filePage,
    formPage,
    agenda,
    synced,
    logs,
  };
  const facts = {
    generatedAt: Date.now(),
    users: { ...id, guest: db.$client.prepare("SELECT id FROM users WHERE email = ?").pluck().get(guestMail) },
    spaces,
    pages: pagesMade,
    notebook,
    whiteboard,
    group: group.id,
    columns: { amount, files, relation, title },
    attachments: { note: attachment, receipt: rowFile, original },
    cookies,
    tokens,
    publicLinks: { open, guarded, password: "link-password", form },
    pending: { invitation, guestInvitation, reset, confirmation },
    password: PASSWORD,
    devices,
    document: { id: plan, incarnation, sequence: document.sequence, update: document.update },
    rows: rows.cursor,
    commands,
    commandOutcome,
    timerLog,
    timerOutcome,
    cover,
    feed,
    oauth: { clientId, access: oauth.access_token, refresh: oauth.refresh_token },
    access,
  };
  await again.close();
  db.$client.pragma("wal_checkpoint(TRUNCATE)");
  const empty = (
    db.$client.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[]
  ).filter((name) => !db.$client.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get());
  console.info(`Tables without a row: ${empty.join(", ")}`);
  db.$client.close();
  await idp.close();
  fs.rmSync(path.join(output, "files"), { recursive: true, force: true });
  for (const folder of ["uploads", "avatars", "icons"]) fs.cpSync(path.join(dataDir, folder), path.join(output, "files", folder), { recursive: true });
  fs.copyFileSync(path.join(dataDir, "nibloft.db.mobile-generation"), path.join(output, "nibloft.db.mobile-generation"));
  fs.writeFileSync(path.join(output, "nibloft.db.gz"), gzipSync(fs.readFileSync(path.join(dataDir, "nibloft.db")), { level: 9 }));
  fs.writeFileSync(path.join(output, "facts.json"), JSON.stringify(facts, null, 2) + "\n");
});

function uuidv7(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}
