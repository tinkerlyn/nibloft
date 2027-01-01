// Makes the database in release-v0.6.0/ with the released server itself, through its own API. Kept to show what is in it and
// to make the one of a later release. In a checkout of v0.6.0, copy this file to apps/server/test/fixtures/release.test.ts and
// run `RELEASE_FIXTURE=/path/to/release-v0.6.0 pnpm vitest run fixtures/release.test` in apps/server. Every name and secret is made up.
// Then rename this file after the new release, and keep the older folders: release-upgrade.test.ts upgrades each of them. The scripts
// that made those are this file as it was in the release after each: release-v0.2.0.ts in v0.3.0, release-v0.3.0.ts in v0.4.0,
// release-v0.4.0.ts in v0.5.0 and release-v0.5.0.ts in v0.6.0.
// Write into texts only what the release's own editors and importers write. Up to v0.4.0 this file linked the pages "Plan" and
// "Plan details" with a node `pageMention`. Every release reads that name, but none ever wrote it: a link to a page is a `pageLink`.
// So the editor shows "This version of Nibloft can't show this block" there, in those older databases alone.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import type { MobileLibraryLinksPage, MobilePersonalPage } from "@nibloft/shared";
import { bytesToBase64, encodeStroke } from "@nibloft/surface";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import yazl from "yazl";
import * as Y from "yjs";
import { bindDocument, type Block, type EditIntent } from "../../../../packages/document-model/src/index.js";
import { makeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { buildApp } from "../../src/app.js";
import { currentStep, totpCode } from "../../src/auth/totp.js";
import { writeContent, type ProseMirrorNode } from "../../src/collab.js";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { changesOfDatabase, recordedSince } from "../../src/row-change-log.js";
import { recordSnapshot } from "../../src/history.js";
import { NOTICE_WAIT } from "../../src/notices.js";
import { configuredBackupDestinations } from "../../src/machine/configured-backup-destinations.js";
import { s256 } from "../../src/oauth.js";
import { pages } from "../../src/db/schema.js";
import { fakeBackupDestinationS3 } from "../backup-destination-double.js";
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
  // Backup destinations are in a file of the operator's, read at every use. The database keeps the jobs.
  const operatorDir = fs.realpathSync(makeTestTempDir("nibloft-release-operator-"));
  const destinationsFile = path.join(operatorDir, "destinations.json");
  const allowDestinations = (...destinations: object[]) =>
    fs.writeFileSync(destinationsFile, JSON.stringify({ scratchDir: path.join(operatorDir, "scratch"), destinations }));
  allowDestinations();
  const storage = fakeBackupDestinationS3();
  const config = loadConfig({
    APP_SECRET: "release-fixture-secret",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    BACKUP_DESTINATIONS_FILE: destinationsFile,
    AI_PROVIDER_ORIGIN: "https://ai.example.test",
    AI_PROVIDER_CREDENTIAL: "fixture-provider-credential",
  });
  const mails: { to: string; text: string }[] = [];
  const app = await buildApp({
    db: openDb(path.join(dataDir, "nibloft.db")),
    config,
    mailSender: async (mail) => void mails.push(mail),
    machineBackups: configuredBackupDestinations(config.backupDestinations, { transport: storage.transport }),
    aiTransport: async (url, init) => aiAnswer(url.pathname, JSON.parse(String(init.body))),
  });
  const idp = await startFakeOidc();
  const anon = new Client(app);

  // People
  const admin = await setupAdmin(app);
  const join = (name: string, from = app) => inviteUser(from, admin, { name, email: `${name.toLowerCase()}@example.test`, password: PASSWORD, locale: "en" });
  const alice = await join("Alice");
  const editor = await join("Editor");
  const reader = await join("Reader");
  const linked = await join("Linked");
  const former = await join("Former");
  const disabled = await join("Disabled");
  const leaver = await join("Leaver");
  // From another address: one may accept ten invitations a minute.
  const elsewhere = { inject: (request: InjectOptions) => app.inject({ ...request, remoteAddress: "192.0.2.1" }) } as unknown as FastifyInstance;
  const founder = await join("Founder", elsewhere);
  const mate = await join("Mate", elsewhere);
  const moved = await join("Moved", elsewhere);
  const applicant = await join("Applicant", elsewhere);
  const greta = await inviteUser(elsewhere, admin, { name: "Greta", email: "greta@example.test", password: PASSWORD, locale: "de" });
  const id = Object.fromEntries(
    await Promise.all(
      Object.entries({ admin, alice, editor, reader, linked, former, disabled, leaver, founder, mate, moved, applicant, greta }).map(async ([name, client]) => [
        name,
        await client.id(),
      ]),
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
  const linkTo = (pageId: string): ProseMirrorNode => ({ type: "pageLink", attrs: { pageId } });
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
    doc(paragraph(text("Final version, see "), linkTo(child)), sharedBlock, { type: "taskList", content: [task] }, paragraph(reminder), paragraph(person)),
  );
  await writeContent(app.collab, app.db, child, doc(paragraph(text("Details for "), linkTo(plan)), sharedBlock));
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

  // What 0.4.0 stores that 0.3.0 did not, or stored otherwise. An archive: a list nested deeper than a page goes, names with
  // "#", a web page with a list right in a list, a gallery and a missing picture, a file that can't be read, extra CSV cells.
  const outline = Array.from({ length: 30 }, (_, i) => `${"  ".repeat(i)}- Level ${i + 1}`).join("\n");
  const quote = `${">".repeat(60)} The innermost quote`;
  const web = [
    "<title>Gallery</title><ul><li>One</li><ul><li>Right in the list</li></ul></ul>",
    '<figure><img src="first.png"><img src="second.png"><figcaption>Two pictures</figcaption></figure>',
    '<table><caption>Prices</caption><tr><td>Paint</td><td>12</td></tr></table><p><img src="gone.png" alt="A missing picture"></p>',
  ].join("\n");
  const archive = await zip({
    "Outline.md": `${outline}\n\n## After the list\n\n[About the language](C%23.md)\n\n- [x] Done\n\n${quote}\n\nThe last line`,
    "C#.md": "# About C#\n\n## Not F#\n\nBack to [the outline](Outline.md)",
    "Gallery.html": web,
    "first.png": image,
    "second.png": image,
    "Broken.docx": "Not a Word file",
    "Stock.csv": "Name,Place,Place\nPaint,Shelf,Cellar,two tins\nBrushes,Drawer,,\n",
  });
  ok(await admin.post("/api/import/files", ...multipart("Import.zip", "application/zip", archive, { workspaceId: team })));
  const importJob = async () => ok(await admin.get(`/api/import/files?workspaceId=${team}`)).job;
  await expect.poll(async () => (await importJob()).status, { timeout: 60_000 }).toBe("done");
  // They are below a page with the archive's name.
  const importedPage = (title: string) =>
    app.db.$client
      .prepare("SELECT p.id FROM pages p JOIN pages folder ON folder.id = p.parent_id WHERE p.title = ? AND folder.title = 'Import'")
      .pluck()
      .get(title) as string;
  const imported = {
    outline: importedPage("Outline"),
    language: importedPage("About C#"),
    gallery: importedPage("Gallery"),
    broken: importedPage("Broken"),
    stock: importedPage("Stock"),
  };
  expect(Object.values(imported).every(Boolean), JSON.stringify((await importJob()).report)).toBe(true);

  // One long line of many styles that overlap, and a passage of it discussed and settled
  const formatted = await admin.createPage(team, "Much formatting");
  const pieces = Array.from({ length: 15 }, (_, i) => `**bold ${i} *both* end** \`code ${i}\` ~~*gone ${i}* on~~ [link ${i}](https://example.test/${i}) plain`);
  ok(await admin.put(`/api/pages/${formatted}/content`, { markdown: `${pieces.join(" ")}\n\nA short line` }));
  const passage = { body: "Is this right?", anchor: { start: "AAAA", end: "BBBB" }, quote: "A short line" };
  const { thread: settled } = ok(await alice.post(`/api/pages/${formatted}/comments`, passage));
  ok(await admin.post(`/api/comments/threads/${settled.id}/replies`, { body: "It is" }));
  ok(await admin.post(`/api/comments/threads/${settled.id}/resolve`, { resolved: true }));

  // Double braces in a row's text, which an automation and a button copy as they are
  const ideas = await database("Ideas");
  const braces = "{{user}} {{user.email}} {{row.title}} {{= 1 + 1}}";
  const [noteColumn, byVariable, byFormula] = [
    await property(ideas, { name: "Note", type: "text" }),
    await property(ideas, { name: "By variable", type: "text" }),
    await property(ideas, { name: "By formula", type: "text" }),
  ];
  const editedAt = await property(ideas, { name: "Edited", type: "last_edited_time" });
  const editedBy = await property(ideas, { name: "Edited by", type: "last_edited_by" });
  const copies = { title: '{{= prop("Note")}}', content: "{{row.Note}}" };
  const copy = await property(ideas, { name: "Copy", type: "button", config: { button: { label: "Copy", steps: [{ type: "create_page", ...copies }] } } });
  const { automation } = ok(
    await admin.post(`/api/databases/${ideas}/automations`, {
      name: "Copy the note",
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [byVariable]: "{{row.Note}}", [byFormula]: '{{= prop("Note")}}' } }],
    }),
  );
  const ideaTitle = ok(await admin.get(`/api/databases/${ideas}`)).database.properties[0].id as string;
  const newIdea = { values: { [ideaTitle]: "Braces", [noteColumn]: braces }, markdown: "# About F#\n\nThe body of a row" };
  const braceRow = ok(await admin.post(`/api/databases/${ideas}/rows`, newIdea)).row.id as string;
  const automationRuns = async () =>
    (ok(await admin.get(`/api/databases/${ideas}/automations`)).automations as { id: string; runs: { error: string | null }[] }[]).find(
      ({ id }) => id === automation.id,
    )!.runs;
  await expect.poll(automationRuns, { timeout: 60_000 }).toMatchObject([{ error: null }]);
  const pressed = { source: { kind: "column", databaseId: ideas, propertyId: copy, rowId: braceRow }, now: "2030-01-01T12:00" };
  const copied = ok(await admin.post("/api/buttons/run", pressed)).created[0].id as string;
  ok(await editor.patch(`/api/pages/${braceRow}`, { title: "Double braces" }));

  // A tracker: ID columns with and without a prefix, statuses of every category, links to projects and sprints with their other
  // side, sub-items and dependencies, saved filters of each kind, a linked view, templates, an automation and a button.
  const option = (name: string, group?: string) => ({ id: name.toLowerCase().replaceAll(" ", "_"), name, color: "gray", ...(group ? { group } : {}) });
  const statuses = [
    option("Backlog", "todo"),
    option("To do", "todo"),
    option("In progress", "in_progress"),
    option("In review", "in_progress"),
    option("Done", "done"),
    option("Dropped", "done"),
  ];
  const projects = await database("Projects");
  const projectKey = await property(projects, { name: "Key", type: "text" });
  const lead = await property(projects, { name: "Lead", type: "person" });
  const sprints = await database("Sprints");
  const sprintDates = await property(sprints, { name: "Dates", type: "date" });
  const issues = await database("Issues");
  const prefixed = await property(issues, { name: "ID", type: "unique_id", config: { prefix: "DEV" } });
  const numbered = await property(issues, { name: "Number", type: "unique_id" });
  const issueStatus = await property(issues, { name: "Status", type: "status", config: { options: statuses } });
  const kind = await property(issues, { name: "Type", type: "select", config: { options: ["Bug", "Feature", "Task"].map((name) => option(name)) } });
  const labels = await property(issues, { name: "Labels", type: "multi_select", config: { options: ["Web", "iPad", "API"].map((name) => option(name)) } });
  const assignee = await property(issues, { name: "Assignee", type: "person" });
  const estimate = await property(issues, { name: "Estimate", type: "number" });
  const due = await property(issues, { name: "Due", type: "date" });
  const closed = await property(issues, { name: "Closed by", type: "text" });
  const project = await property(issues, { name: "Project", type: "relation", config: { databaseId: projects }, twoWay: true });
  const sprint = await property(issues, { name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay: true });
  const { properties: structured } = ok(await admin.put(`/api/databases/${issues}/structure`, { subItems: true, dependencies: true }));
  const role = (name: string) => structured.find((column: { config: { role?: string } }) => column.config.role === name).id as string;
  const [parent, children, blockedBy, blocks] = [role("parent"), role("children"), role("blockedBy"), role("blocks")];
  ok(await admin.patch(`/api/databases/${issues}/properties/${blocks}`, { config: { shiftDependents: true } }));
  const keyText = await property(issues, { name: "Key", type: "formula", config: { expression: 'prop("Project").first().prop("Key") + "-" + prop("ID")' } });
  const projectIssues = ok(await admin.get(`/api/databases/${issues}/properties`)).properties.find(({ id }: { id: string }) => id === project).config
    .twinPropertyId as string;
  const points = await property(projects, {
    name: "Points",
    type: "rollup",
    config: { relationPropertyId: projectIssues, targetPropertyId: estimate, rollupFunction: "sum" },
  });
  const finish = await property(issues, {
    name: "Finish",
    type: "button",
    config: { button: { label: "Finish", steps: [{ type: "update_row", values: { [issueStatus]: "Done" } }] } },
  });

  const website = await row(projects, "Website", { [projectKey]: "WEB", [lead]: [id.alice] });
  const tablet = await row(projects, "Tablet app", { [projectKey]: "APP", [lead]: [id.admin] });
  const firstSprint = await row(sprints, "Sprint 1", { [sprintDates]: { start: "2030-01-07", end: "2030-01-18" } });
  const nextSprint = await row(sprints, "Sprint 2", { [sprintDates]: { start: "2030-01-21", end: "2030-02-01" } });
  const issue = (title: string, status: string, type: string, values: object) => row(issues, title, { [issueStatus]: status, [kind]: type, ...values });
  const on = (start: string) => ({ [due]: { start, end: null } });
  const signIn = await issue("New sign-in page", "in_progress", "feature", {
    [project]: [website],
    [sprint]: [firstSprint],
    [labels]: ["web"],
    ...on("2030-01-10"),
  });
  const layout = await issue("Lay out the form", "done", "task", {
    [project]: [website],
    [sprint]: [firstSprint],
    [parent]: [signIn],
    [assignee]: [id.alice],
    [estimate]: 3,
  });
  const checks = await issue("Check what is typed", "in_review", "task", {
    [project]: [website],
    [sprint]: [firstSprint],
    [parent]: [signIn],
    [blockedBy]: [layout],
    [assignee]: [id.alice, id.admin],
    [estimate]: 5,
    ...on("2030-01-14"),
  });
  const crash = await issue("Crash when offline", "to_do", "bug", {
    [project]: [tablet],
    [sprint]: [nextSprint],
    [blockedBy]: [checks, signIn],
    [labels]: ["ipad", "api"],
    [assignee]: [id.admin],
    [estimate]: 8,
    ...on("2030-01-24"),
  });
  const someday = await issue("Dark icons", "backlog", "feature", { [project]: [tablet, website], [labels]: ["ipad"] });
  const dropped = await issue("Faster start", "dropped", "task", { [project]: [tablet], [estimate]: 1 });
  // The highest number belongs to a row in the trash.
  const binned = await issue("Made twice", "to_do", "bug", { [project]: [website], [parent]: [signIn] });
  ok(await admin.delete(`/api/pages/${binned}`));

  // Saved views: each kind of filter, all of them or any of them, with chips, sorts, groups and columns
  const issueView = async (name: string, type: string, config: object, owner?: object) => {
    const made = ok(await admin.post(`/api/databases/${issues}/views`, { name, type, owner })).view.id as string;
    ok(await admin.patch(`/api/databases/${issues}/views/${made}`, { config }));
    return made;
  };
  const is = (propertyId: string, operator: string, value?: string | number) => ({ propertyId, operator, ...(value === undefined ? {} : { value }) });
  const views = [
    await issueView("Website board", "board", {
      filters: [is(project, "contains", "Website"), is(issueStatus, "is_not", "dropped")],
      groupBy: issueStatus,
      groupOrder: ["done", "in_progress"],
      collapsedGroups: ["backlog"],
      subGroupBy: sprint,
      columns: [{ propertyId: estimate, width: 90 }, { propertyId: prefixed }, { propertyId: numbered, hidden: true }],
    }),
    await issueView("Mine, or bugs", "table", {
      filters: [is(assignee, "contains", "me"), is(kind, "is", "bug")],
      filterMode: "or",
      sorts: [{ propertyId: estimate, direction: "desc" }],
      calculations: { [estimate]: "sum" },
    }),
    await issueView("Mine in review", "list", {
      filters: [is(assignee, "contains", "me"), is(issueStatus, "is", "in_review")],
      filterMode: "and",
      simpleFilters: [is(sprint, "contains", "Sprint 1")],
      groupBy: project,
    }),
    await issueView("Either label, blocked", "table", {
      filters: [is(labels, "contains", "web"), is(labels, "contains", "ipad")],
      filterMode: "or",
      simpleFilters: [is(blockedBy, "is_not_empty"), is(prefixed, "gt", 2), is(assignee, "contains", id.admin)],
    }),
    await issueView("Top level by date", "timeline", {
      filters: [is(parent, "is_empty"), is(due, "between", "2030-01-01/2030-01-31")],
      dateProperty: due,
      timelineScale: "week",
    }),
  ];
  const standup = await admin.createPage(team, "Stand-up");
  const placed = { pageId: standup, blockId: "issues-1" };
  const linkedBlock = { type: "databaseBlock", attrs: { pageId: issues, linked: true, linkId: placed.blockId } };
  ok(await admin.put(`/api/pages/${standup}/content`, { content: doc(paragraph(text("What we look at every day")), linkedBlock) }));
  const linkedViews = [
    await issueView("This sprint", "board", { filters: [is(sprint, "contains", "Sprint 1")], groupBy: assignee }, placed),
    await issueView("Not planned", "list", { filters: [is(sprint, "is_empty")] }, placed),
  ];

  // Two templates, one of which new rows start from
  const rowTemplate = async (title: string, values: object, markdown: string) => {
    const made = ok(await admin.post(`/api/databases/${issues}/templates`)).template.id as string;
    ok(await admin.patch(`/api/databases/${issues}/rows/${made}`, { title, values }));
    ok(await admin.put(`/api/pages/${made}/content`, { markdown }));
    return made;
  };
  const bugTemplate = await rowTemplate("Bug", { [kind]: "bug", [issueStatus]: "to_do", [project]: [website], [labels]: ["web"] }, "## What happens");
  await rowTemplate("Feature", { [kind]: "feature", [issueStatus]: "backlog", [estimate]: 2 }, "## What for");
  ok(await admin.put(`/api/databases/${issues}/default-template`, { templateId: bugTemplate }));

  const whenDone = ok(
    await admin.post(`/api/databases/${issues}/automations`, {
      name: "Say who closed it",
      trigger: { type: "property_changed", propertyId: issueStatus, to: "Done" },
      steps: [{ type: "update_row", values: { [closed]: "{{user}}" } }],
    }),
  ).automation.id as string;

  // What 0.5.0 stores that 0.4.0 did not: an ID column that counts by project, with former keys, a key brought along and numbers
  // whose items are gone; every kind of link; options and properties for some items only; a customised page; a board of projects
  // with cards in an order made by hand; filters on exact rows; changes of rows by all kinds of writers.
  const products = await database("Products");
  const productKey = await property(products, { name: "Key", type: "text" });
  const product = async (name: string, key: string) =>
    ok(await admin.post(`/api/databases/${products}/rows`, { title: name, values: { [productKey]: key } })).row.id as string;
  const [web2, app2, handbook] = [await product("Website", "web"), await product("Tablet app", "APP"), await product("Handbook", "DOC")];
  const work = await database("Work items");
  const workUrl = `/api/databases/${work}`;
  const ref = await property(work, { name: "ID", type: "unique_id", config: { prefix: "TASK" } });
  const ofProduct = await property(work, { name: "Product", type: "relation", config: { databaseId: products }, twoWay: true });
  const sort = await property(work, { name: "Type", type: "select", config: { options: ["Bug", "Idea"].map((name) => option(name)) } });
  const severity = await property(work, { name: "Severity", type: "select", config: { options: ["Low", "High"].map((name) => option(name)) } });
  const owner = await property(work, { name: "Owner", type: "person" });
  const size = await property(work, { name: "Size", type: "number" });
  const doneBy = await property(work, { name: "Done by", type: "text" });
  const item = async (title: string, values: object = {}, more: object = {}) =>
    ok(await admin.post(`${workUrl}/rows`, { title, values, ...more })).row.id as string;
  const change = async (client: Client, row: string, body: object) => ok(await client.patch(`${workUrl}/rows/${row}`, body));

  // Two from when the column counted for all of them: TASK-1 becomes WEB-1, TASK-2 has no project and becomes GEN-1.
  const early = await item("Sign in with a passkey", { [ofProduct]: [web2] });
  const loose = await item("Tidy up the cellar");
  ok(await admin.put(`${workUrl}/properties/${ref}/meaning`, { numberBy: { relationPropertyId: ofProduct, keyPropertyId: productKey, prefix: "GEN" } }));
  ok(await admin.put(`${workUrl}/properties/${owner}/meaning`, { single: true }));
  const offered = (...isAnyOf: string[]) => ({ when: { propertyId: ofProduct, isAnyOf } });
  const stage = await property(work, {
    name: "Stage",
    type: "status",
    config: {
      options: [
        option("Open", "todo"),
        { ...option("In the browser", "in_progress"), ...offered(web2) },
        { ...option("In TestFlight", "in_progress"), ...offered(app2) },
        { ...option("In print", "in_progress"), ...offered(handbook, web2) },
        option("Finished", "done"),
      ],
    },
  });
  const { properties: linkColumns } = ok(await admin.put(`${workUrl}/structure`, { subItems: true, dependencies: true, duplicates: true, related: true }));
  const link = Object.fromEntries(
    linkColumns.flatMap(({ id, config }: { id: string; config: { role?: string } }) => (config.role ? [[config.role, id]] : [])),
  ) as Record<"parent" | "children" | "blockedBy" | "blocks" | "duplicates" | "duplicatedBy" | "related", string>;
  expect(Object.keys(link)).toHaveLength(7);

  const header = await item("The header jumps", { [ofProduct]: [web2], [sort]: "bug", [severity]: "high", [owner]: [id.alice], [link.parent]: [early] });
  const wanderer = await item("Search is slow", { [ofProduct]: [web2], [sort]: "bug", [severity]: "low", [size]: 3, [link.blockedBy]: [header] });
  const offline = await item("Draw without a connection", { [ofProduct]: [app2], [sort]: "idea", [size]: 8, [link.related]: [early, loose] });
  const copyOf = await item("Header moves about", { [ofProduct]: [web2], [sort]: "bug", [link.duplicates]: [header] });
  const brought = await item("Came with its key", { [ofProduct]: [app2] }, { keys: { [ref]: "APP-12" } });
  const inTrash = await item("Not needed", { [ofProduct]: [web2] });
  await change(admin, copyOf, { values: { [link.related]: [inTrash] } });
  ok(await admin.delete(`/api/pages/${inTrash}`));
  // The newest of the website and of the app, deleted for good: WEB-6 and APP-13 are never given out again.
  for (const of of [web2, app2]) {
    const gone = await item("Deleted for good", { [ofProduct]: [of] });
    ok(await admin.delete(`/api/pages/${gone}`));
    ok(await admin.delete(`/api/pages/${gone}/permanent`));
  }
  // From the website to the app: APP-14, and still found as WEB-3
  await change(admin, wanderer, { values: { [ofProduct]: [app2] } });

  const arrangement = (sections: object[]) => ({
    format: 1,
    layouts: [
      {
        id: "bugs",
        name: "Bugs",
        when: { propertyId: sort, isAnyOf: ["bug"] },
        header: { icon: "beside", cover: false, pinned: [ref, stage] },
        tabs: [{ id: "tab-1", name: "", main: sections, side: [{ id: "talk", kind: "comments", title: "", folded: true }] }],
      },
      { id: "others", name: "Everything else", tabs: [{ id: "tab-1", name: "", main: [{ id: "body", kind: "text", title: "", folded: false }], side: [] }] },
    ],
    properties: { [severity]: { propertyId: sort, isAnyOf: ["bug"] } },
  });
  const [facing, body, connected] = [
    {
      id: "what",
      kind: "properties",
      title: "What it is about",
      folded: false,
      items: [
        { propertyId: severity, show: "always" },
        { propertyId: owner, show: "filled" },
        { propertyId: size, show: "never" },
      ],
    },
    { id: "body", kind: "text", title: "", folded: false },
    { id: "links", kind: "links", title: "Belongs together", folded: false },
  ];
  ok(await admin.put(`${workUrl}/presentation`, { baseVersion: 0, document: arrangement([body, facing]) }));
  ok(await admin.put(`${workUrl}/presentation`, { baseVersion: 1, document: arrangement([facing, body, connected]) }));

  const workView = async (name: string, type: string, config: object, owner?: object) => {
    const made = ok(await admin.post(`${workUrl}/views`, { name, type, owner })).view.id as string;
    ok(await admin.patch(`${workUrl}/views/${made}`, { config }));
    return made;
  };
  const exactly = (...rowIds: string[]) => ({ propertyId: ofProduct, operator: "contains", rowIds });
  const onWebsite = { pageId: web2, blockId: "work-1" };
  const workBlock = { type: "databaseBlock", attrs: { pageId: work, linked: true, linkId: onWebsite.blockId } };
  ok(await admin.put(`/api/pages/${web2}/content`, { content: doc(paragraph(text("Its items")), workBlock) }));
  const workViews = {
    board: await workView("By product", "board", { groupBy: ofProduct, relatedGroups: "all", groupOrder: [app2, handbook, web2] }),
    exact: await workView("Website or app", "table", { filters: [exactly(web2, app2)], simpleFilters: [{ ...exactly(app2), operator: "not_contains" }] }),
    blocked: await workView("Blocked", "list", { filters: [{ propertyId: "$blocked", operator: "checked" }] }),
    bugs: await workView("Bugs", "table", { filters: [is(sort, "is", "bug")] }),
    thisPage: await workView("Of this product", "table", { filters: [exactly("@page")] }, onWebsite),
  };
  // By hand: a card within its column, one before another, and one dropped into another column at its place
  await change(admin, brought, { after: wanderer });
  ok(await admin.post(`${workUrl}/rows/${offline}/move`, { before: wanderer }));
  await change(admin, loose, { values: { [ofProduct]: [app2] }, after: wanderer });
  await change(admin, copyOf, { after: null });

  // Everyday changes, by several people and by an automation
  ok(
    await admin.post(`${workUrl}/automations`, {
      name: "Say who finished it",
      trigger: { type: "property_changed", propertyId: stage, to: "Finished" },
      steps: [{ type: "update_row", values: { [doneBy]: "{{user}}" } }],
    }),
  );
  await change(alice, header, { values: { [stage]: "in_the_browser", [size]: 2 } });
  await change(editor, header, { title: "The header jumps on a phone", values: { [size]: null } });
  await change(editor, early, { values: { [stage]: "finished", [owner]: [id.editor] } });
  // An automation runs as whoever made it.
  await expect.poll(async () => ok(await admin.get(`${workUrl}/rows/${early}`)).row.values[doneBy], { timeout: 60_000 }).toBe("Boris");
  ok(await alice.delete(`/api/pages/${brought}`));
  ok(await alice.post(`/api/pages/${brought}/restore`));

  // A public link to the board alone, and a guest who has one item and nothing around it
  const board = ok(await admin.put(`/api/pages/${work}/public-link`, { views: { [work]: [workViews.board] } })).link.token as string;
  const visitorMail = "visitor@example.test";
  const visitorInvite = ok(await admin.post(`/api/pages/${header}/guests`, { email: visitorMail, role: "editor" })).url.split("/invite/")[1] as string;
  const visitor = new Client(elsewhere);
  ok(await visitor.post(`/api/invitations/${visitorInvite}/accept`, { email: visitorMail, name: "Visitor", password: PASSWORD, locale: "en" }));
  await change(visitor, header, { values: { [severity]: "low" } });

  // Embeds on a published page, one of a site the administrator allowed; features and plugins switched; the map's database in German
  const site = "https://charts.example.test";
  ok(await admin.patch("/api/admin/plugins/embed", { values: { allowedSites: `${site}/\nhttps://boards.example.test` } }));
  for (const [plugin, enabled] of Object.entries({ core_graph: false, core_notion_import: false, map: true }))
    ok(await admin.patch(`/api/admin/plugins/${plugin}`, { enabled }));
  const embeds = await admin.createPage(team, "Embeds", plan);
  const embed = (url: string): ProseMirrorNode => ({ type: "plugin_embed__embed", attrs: { data: { url } } });
  const embedded = doc(embed(`${site}/d/visitors`), embed("https://open.spotify.com/track/0000000000000000000000"));
  ok(await admin.put(`/api/pages/${embeds}/content`, { content: embedded }));
  const trips = await greta.createPage(await greta.personalWorkspace(), "Reisen");
  const places = ok(await greta.post("/api/plugins/map/databases", { pageId: trips })).databaseId as string;
  ok(await greta.post("/api/plugins/map/places", { db: places, title: "Leuchtturm", lat: 10.5, lng: 20.25 }));

  // An icon larger than any screen shows it: stored smaller, in another format
  const large = await sharp({ create: { width: 600, height: 600, channels: 3, background: "#3366cc" } })
    .png()
    .toBuffer();
  const { icon } = ok(await alice.post("/api/icons", ...multipart("large.png", "image/png", large)));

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
  const identity = app.db.$client.prepare("SELECT issuer, subject FROM sso_identities WHERE user_id = ?").get(id.linked);
  expect(identity).toEqual({ issuer: idp.issuer, subject: "linked-subject" });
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
  ok(await anon.request("PATCH", `${workUrl}/rows/${offline}`, { values: { [size]: 5 } }, bearer(tokens.write)));

  // A team made by an integration: its owner and members, who waits and who was removed, limits, groups, spaces and keys
  const machine = async (secret: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await anon.request(method, `/api/machine/v1${url}`, body, { ...bearer(secret), ...headers });
    expect(response.statusCode, `${method} ${url} ${response.body}`).toBeLessThan(300);
    return { body: response.body ? response.json() : undefined, etag: String(response.headers.etag) };
  };
  const once = () => ({ "idempotency-key": randomUUID() });
  const issueKey = async (name: string, scope: object, actions: string[]) =>
    ok(await admin.post("/api/admin/machine-keys", { name, scope, actions })) as { secret: string; key: { id: string } };
  const integration = await issueKey("Provisioning", { kind: "instance" }, [
    "accounts:read",
    "accounts:write",
    "teams:write",
    "team-keys:write",
    "members:read",
    "members:write",
    "policy:read",
    "policy:write",
    "usage:read",
    "scoped-backups:run",
  ]);
  const { secret: provisioning } = integration;
  const studio = (await machine(provisioning, "POST", "/teams", { name: "Studio", ownerId: id.founder }, once())).body.team.id as string;
  const studioPath = `/teams/${studio}`;
  await machine(provisioning, "PUT", `${studioPath}/members/${id.mate}`, { role: "admin" });
  await machine(provisioning, "PUT", `${studioPath}/members/${id.moved}`, { role: "member" });
  const teamKey = (
    await machine(
      provisioning,
      "POST",
      `${studioPath}/keys`,
      { name: "Studio members", actions: ["members:read", "members:write", "groups:read", "groups:write", "policy:read", "policy:write", "usage:read"] },
      once(),
    )
  ).body as { secret: string; key: { id: string } };
  const teamPolicy = {
    limits: { activeMembers: 5, storageBytes: 50_000_000, historyDays: 30, aiRequestsPerDay: 40 },
    features: { memberApproval: true, publicForms: false },
    pluginAllowlist: ["timer"],
  };
  await machine(teamKey.secret, "PATCH", `${studioPath}/policy`, teamPolicy, { "if-match": '"0"' });
  const accountPolicy = { limits: { apiCallsPerMinute: 120, storageBytes: 10_000_000 }, features: { publicLinks: false } };
  await machine(provisioning, "PATCH", `/accounts/${id.mate}/policy`, accountPolicy, { "if-match": '"0"' });
  await machine(teamKey.secret, "PATCH", `${studioPath}/storage-allocations`, { allocations: { [id.mate!]: 5_000_000 } }, { "if-match": '"0"' });

  const studioSpace = ok(await founder.post(`/api/teams/${studio}/workspaces`, { name: "Studio space" })).workspace.id as string;
  await member(founder, studioSpace, id.moved!, "editor");
  const teamGroup = async (method: string, url: string, body?: object) => {
    const { etag } = await machine(teamKey.secret, "GET", `${studioPath}/groups`);
    return (await machine(teamKey.secret, method, `${studioPath}/groups${url}`, body, { "if-match": etag })).body;
  };
  const crew = (await teamGroup("POST", "", { name: "Crew" })).group.id as string;
  await teamGroup("PUT", `/${crew}/members/${id.mate}`);
  ok(await founder.put(`/api/workspaces/${studioSpace}/groups`, { groupId: crew, role: "editor" }));

  // The applicant asked and was approved, and has not come in yet.
  const refused = await anon.request("PUT", `/api/machine/v1${studioPath}/members/${id.applicant}`, { role: "member" }, bearer(teamKey.secret));
  expect(refused.statusCode, refused.body).toBe(409);
  const capacity = await machine(teamKey.secret, "GET", `${studioPath}/member-capacity`);
  const waiting = { waitingId: capacity.body.waiting[0].id, accountId: id.applicant, role: "member", validMinutes: 1440 };
  await machine(teamKey.secret, "POST", `${studioPath}/member-approvals`, waiting, { "if-match": capacity.etag, ...once() });
  await machine(teamKey.secret, "POST", `${studioPath}/invitations`, { email: "invited@example.test", role: "member" });
  const staged = (await machine(provisioning, "POST", "/accounts/staged", { name: "Staged", email: "staged@example.test" }, once())).body.account.id as string;

  // Someone removed from the team asks for a draft left on their device.
  const recovery = ok(await moved.post("/api/auth/draft-recovery/scope", { workspaceId: studioSpace }));
  await machine(teamKey.secret, "DELETE", `${studioPath}/members/${id.moved}`);
  const draft = { ...recovery, draftRef: randomUUID() };
  const draftRequest = ok(await moved.post("/api/auth/draft-recovery/request", draft)).requestId as string;

  // A database of which a public link shows one view, without a column
  const roadmap = ok(await founder.post("/api/databases", { workspaceId: studioSpace, title: "Roadmap" })).database;
  const roadmapProperty = async (body: object) => ok(await founder.post(`/api/databases/${roadmap.id}/properties`, body)).property.id as string;
  const budget = await roadmapProperty({ name: "Budget", type: "number" });
  const evidence = await roadmapProperty({ name: "Evidence", type: "file" });
  const idea = ok(await founder.post(`/api/databases/${roadmap.id}/rows`, { values: { [roadmap.properties[0].id]: "Dark mode", [budget]: 4242 } })).row
    .id as string;
  const publicView = ok(await founder.post(`/api/databases/${roadmap.id}/views`, { name: "For everyone", type: "table" })).view.id as string;
  const hideBudget = { columns: [{ propertyId: budget, hidden: true }] };
  ok(await founder.patch(`/api/databases/${roadmap.id}/views/${publicView}`, { config: hideBudget }));
  const chosen = ok(await founder.put(`/api/pages/${roadmap.id}/public-link`, { views: { [roadmap.id]: [publicView] } })).link.token as string;

  // A Document as the iPad's editor writes it, with its strict updates, and a file added to a row there
  const guide = await founder.createPage(studioSpace, "Studio guide");
  const founderAuth = bearer((await signInDevice(anon, founder)).access_token);
  const current = ok(await anon.request("GET", `${mobile}/documents/snapshot?id=${guide}`, undefined, founderAuth));
  const generation = ok(await anon.request("GET", `${mobile}/catalog/snapshot`, undefined, founderAuth)).watermark.incarnation as string;
  const updates = editOnIpad(current.update, { id: id.founder!, name: "Founder" }).map((update) => ({
    id: uuidv7(),
    update: Buffer.from(update).toString("base64url"),
  }));
  while (updates.length) {
    const batch = { id: guide, incarnation: generation, strict: true, updates: updates.splice(0, 16) };
    ok(await anon.post(`${mobile}/documents/updates`, batch, founderAuth));
  }
  const { tasks } = ok(await founder.get(`/api/tasks?workspaceId=${studioSpace}`));
  expect(tasks).toHaveLength(1);
  ok(await founder.post("/api/tasks/check", { pageId: guide, key: tasks[0].key, text: tasks[0].text, checked: true }));
  const sketch = Buffer.from("Made on the iPad\n");
  const upload = {
    incarnation: generation,
    requestId: uuidv7(),
    filename: "sketch.txt",
    mediaType: "text/plain",
    size: sketch.length,
    sha256: createHash("sha256").update(sketch).digest("hex"),
    target: { kind: "fileCell", workspaceId: studioSpace, databaseId: roadmap.id, rowId: idea, propertyId: evidence },
  };
  const uploads = `${mobile}/assets/uploads`;
  const { stageId } = ok(await anon.post(uploads, upload, founderAuth));
  const chunk = `${uploads}?${new URLSearchParams({ incarnation: generation, stageId, offset: "0" })}`;
  ok(await anon.request("PATCH", chunk, sketch, { ...founderAuth, "content-type": "application/octet-stream" }));
  const { fileUpload } = ok(await anon.post(`${uploads}/finalize`, { incarnation: generation, stageId, requestId: uuidv7() }, founderAuth));
  const { fields } = ok(await anon.request("GET", `${mobile}/commands/revisions?id=${idea}`, undefined, founderAuth));
  const cell = {
    id: uuidv7(),
    type: "row.setCells",
    dependsOn: [],
    base: { [`p:${evidence}`]: fields[`p:${evidence}`].revision },
    payload: {
      id: idea,
      databaseId: roadmap.id,
      values: { [evidence]: [{ id: fileUpload.attachmentId, name: "sketch.txt" }] },
      exactBases: true,
      fileUploadId: upload.requestId,
    },
  };
  expect(ok(await anon.post(`${mobile}/commands`, { incarnation: generation, commands: [cell] }, founderAuth)).outcomes[0].outcome).toBe("applied");

  // History being thinned out, an answer of the AI provider, a backup of the team and the schedule of the server's own
  recordSnapshot(app.db, guide, { content: doc(paragraph(text("Before the rewrite"))), authors: [id.founder!], force: true });
  ok(await founder.post(`/api/workspaces/${studioSpace}/history-retention/review`));
  const question = { resourceId: guide, input: "Summarise" };
  const { quoteId, confirmation: quoted } = ok(await founder.post("/api/ai/v1/quotes", { ...question, model: "example-text" }));
  ok(await founder.post("/api/ai/v1/requests", { ...question, quoteId, confirmation: quoted }));
  const destination = { name: "studio-backups", generation: randomUUID() };
  allowDestinations({ ...destination, scope: { kind: "team", id: studio }, s3: storage.target(destination.name, destination.generation).settings });
  const capture = { destination: destination.name, generation: destination.generation, operation: "capture" };
  const backup = (await machine(provisioning, "POST", `${studioPath}/backups`, capture, once())).body.id as string;
  await expect
    .poll(() => app.db.$client.prepare("SELECT state FROM machine_backup_jobs WHERE id = ?").pluck().get(backup), { timeout: 60_000 })
    .toBe("succeeded");
  const schedule = {
    frequency: "weekly",
    weekday: (new Date().getUTCDay() + 3) % 7,
    timeZone: "UTC",
    destination: { type: "webdav", url: "https://files.example.test/backups/", username: "backup", password: "webdav-password" },
    keep: 4,
  };
  ok(await admin.put("/api/admin/backups/schedule", schedule));

  // Pending: two invitations, a password reset and changed addresses, one of them confirmed
  const invitation = ok(await admin.post("/api/admin/invitations", { email: "new@example.test" })).url.split("/invite/")[1] as string;
  const guestInvitation = ok(await admin.post(`/api/pages/${plan}/guests`, { email: "later@example.test", role: "viewer" })).url.split("/invite/")[1] as string;
  ok(await anon.post("/api/auth/forgot", { email: "reader@example.test" }));
  ok(await alice.patch("/api/auth/me", { email: "alice-new@example.test", currentPassword: PASSWORD }));
  const mateMail = "mate@studio.example.test";
  ok(await mate.patch("/api/auth/me", { email: mateMail, currentPassword: PASSWORD }));
  const expected = ["reader@example.test", "alice-new@example.test", mateMail];
  await expect.poll(() => mails.filter(({ to }) => expected.includes(to)).length).toBe(3);
  const mailed = (to: string, route: string) => mails.find((mail) => mail.to === to)!.text.match(new RegExp(`/${route}[/#?=a-z]*?([\\w-]{20,})`))![1]!;
  const reset = mailed("reader@example.test", "reset");
  const confirmation = mailed("alice-new@example.test", "confirm-email");
  ok(await mate.post("/api/auth/confirm-email", { token: mailed(mateMail, "confirm-email") }));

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
  // An iPad's copy of the items, and a change made there after it
  let workCopy = ok(await anon.request("GET", `${mobile}/database/projection?databaseId=${work}`, undefined, adminAuth));
  const copiedItems: { op: string; key: string; frame?: unknown }[] = [...workCopy.changes];
  while (workCopy.more) {
    const { generation, position } = workCopy.cursor;
    workCopy = ok(
      await anon.request("GET", `${mobile}/database/projection?${new URLSearchParams({ databaseId: work, generation, position })}`, undefined, adminAuth),
    );
    copiedItems.push(...workCopy.changes);
  }
  const { fields: offlineFields } = ok(await anon.request("GET", `${mobile}/commands/revisions?id=${offline}`, undefined, adminAuth));
  const onIpad = {
    id: uuidv7(),
    type: "row.setCells",
    dependsOn: [],
    base: { [`p:${stage}`]: offlineFields[`p:${stage}`].revision },
    payload: { id: offline, databaseId: work, values: { [stage]: "in_testflight" }, after: wanderer },
  };
  const { outcomes: ipadOutcomes } = ok(await anon.post(`${mobile}/commands`, { incarnation, commands: [onIpad] }, adminAuth));
  expect(ipadOutcomes[0].outcome).toBe("applied");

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

  // What 0.6.0 stores that 0.5.0 did not: a task list with statuses of all five categories, an item's page with a header, tabs, a side
  // column and every kind of section, a layout per type, views as sections, files of an item, comments with formatting, links, files and
  // reactions, who watches what, notices in every state, and choices of what one is told.
  const efforts = await database("Efforts");
  const effortKey = await property(efforts, { name: "Key", type: "text" });
  const effortNote = await property(efforts, { name: "Note", type: "text" });
  const effort = async (name: string, key: string) =>
    ok(await admin.post(`/api/databases/${efforts}/rows`, { title: name, values: { [effortKey]: key } })).row.id as string;
  const [garden, kitchen] = [await effort("Garden", "GRD"), await effort("Kitchen", "KIT")];
  const tickets = await database("Tickets");
  const ticketsUrl = `/api/databases/${tickets}`;
  const nr = await property(tickets, { name: "Nr", type: "unique_id", config: { prefix: "TKT" } });
  const five = [
    option("Someday", "backlog"),
    option("Open", "todo"),
    option("Doing", "in_progress"),
    option("Done", "done"),
    option("Called off", "cancelled"),
  ];
  const state = await property(tickets, { name: "State", type: "status", config: { options: five } });
  const who = await property(tickets, { name: "Responsible", type: "person" });
  const until = await property(tickets, { name: "Until", type: "date" });
  const sortOf = await property(tickets, { name: "Kind", type: "select", config: { options: ["Bug", "Feature"].map((name) => option(name)) } });
  const ofEffort = await property(tickets, { name: "Effort", type: "relation", config: { databaseId: efforts }, twoWay: true });
  const steps = await property(tickets, { name: "Steps", type: "text" });
  const proof = await property(tickets, { name: "Proof", type: "file" });
  ok(await admin.put(`${ticketsUrl}/properties/${nr}/meaning`, { numberBy: { relationPropertyId: ofEffort, keyPropertyId: effortKey, prefix: "TKT" } }));
  ok(await admin.put(`${ticketsUrl}/structure`, { subItems: true, related: true }));
  ok(await admin.put(`${ticketsUrl}/task-columns`, { status: state, assignee: who, due: until }));

  const ticketView = async (name: string, type: string, config: object, owner?: object) => {
    const made = ok(await admin.post(`${ticketsUrl}/views`, { name, type, owner })).view.id as string;
    ok(await admin.patch(`${ticketsUrl}/views/${made}`, { config }));
    return made;
  };
  const ofEffortPage = { pageId: efforts, blockId: "its-tickets" };
  const ticketViews = {
    notClosed: await ticketView("Not closed", "table", { filters: [{ propertyId: state, operator: "is_not", categories: ["done", "cancelled"] }] }),
    byCategory: await ticketView("By category", "board", { groupBy: state, groupCategories: true }),
    section: await ticketView("Its tickets", "list", { sorts: [{ propertyId: until, direction: "asc" }] }, ofEffortPage),
  };

  // The pages: bugs with three tabs, features with two columns, all others in one. Of an effort: its tickets, and all that is open.
  const part = (kind: string, more: object = {}) => ({ id: kind, kind, title: "", folded: false, ...more });
  const listed = (sectionId: string, title: string, ...ids: string[]) => ({
    ...{ id: sectionId, kind: "properties", title, folded: false },
    items: ids.map((propertyId, index) => ({ propertyId, show: index ? "filled" : "always" })),
  });
  const ticketPages = {
    format: 1,
    layouts: [
      {
        ...{ id: "bugs", name: "Bugs", when: { propertyId: sortOf, isAnyOf: ["bug"] } },
        header: { icon: "beside", cover: false, pinned: [nr, state, who] },
        tabs: [
          {
            id: "report",
            name: "Report",
            main: [listed("facts", "What happens", steps, until), part("text")],
            side: [part("links", { title: "Belongs together" })],
          },
          { id: "work", name: "Work", main: [part("files"), part("activity", { folded: true })], side: [] },
          { id: "talk", name: "Discussion", main: [part("comments")], side: [part("backlinks")] },
        ],
      },
      {
        ...{ id: "features", name: "", when: { propertyId: sortOf, isAnyOf: ["feature"] } },
        header: { icon: "none", cover: true, pinned: [] },
        tabs: [
          {
            ...{ id: "one", name: "" },
            main: [part("text"), part("files", { when: { propertyId: state, isAnyOf: ["doing", "done"] } })],
            side: [
              listed("about", "About", ofEffort, until),
              { ...part("plugin", { title: "Forecast" }), pluginId: "forecast", name: "chart", fallback: "The plugin Forecast shows a chart here." },
            ],
          },
        ],
      },
      { id: "others", name: "", tabs: [{ id: "all", name: "", main: [listed("most", "", state, who), part("text"), part("activity")], side: [] }] },
    ],
    properties: { [steps]: { propertyId: sortOf, isAnyOf: ["bug"] } },
  };
  ok(await admin.put(`${ticketsUrl}/presentation`, { baseVersion: 0, document: ticketPages }));
  const shownView = (sectionId: string, title: string, viewId: string, more: object = {}) => ({
    ...{ id: sectionId, kind: "view", title, folded: false, databaseId: tickets, viewId },
    ...more,
  });
  const effortPages = {
    format: 1,
    layouts: [
      {
        ...{ id: "every", name: "" },
        tabs: [
          { id: "overview", name: "Overview", main: [listed("note", "", effortKey, effortNote), part("text")], side: [] },
          {
            ...{ id: "tickets", name: "Tickets" },
            main: [shownView(ofEffortPage.blockId, "", ticketViews.section, { within: ofEffort }), shownView("open", "Open anywhere", ticketViews.notClosed)],
            side: [],
          },
        ],
      },
    ],
    properties: {},
  };
  ok(await admin.put(`/api/databases/${efforts}/presentation`, { baseVersion: 0, document: effortPages }));

  // What people watch and want to be told, before anything happens
  ok(await alice.put(`/api/views/${ticketViews.notClosed}/watch`, { watching: true }));
  ok(await editor.put("/api/account/watching", { commented: false, created: false }));
  ok(await alice.put("/api/account/email", { watched: true, replies: false }));

  const ticket = async (title: string, values: object, client = admin) => ok(await client.post(`${ticketsUrl}/rows`, { title, values })).row.id as string;
  const editTicket = async (client: Client, row: string, values: object) => ok(await client.patch(`${ticketsUrl}/rows/${row}`, { values }));
  const leak = await ticket("The tap drips", { [sortOf]: "bug", [state]: "open", [ofEffort]: [kitchen], [steps]: "Turn it off and wait" });
  const shelf = await ticket("A shelf for spices", { [sortOf]: "feature", [state]: "someday", [ofEffort]: [kitchen], [who]: [id.admin] }, alice);
  const pond = await ticket("A pond", { [sortOf]: "feature", [state]: "called_off", [ofEffort]: [garden] });
  const fence = await ticket("Paint the fence", { [state]: "done", [ofEffort]: [garden] }, editor);
  const ticketIds = { leak, shelf, pond, fence };

  // A key written in a text is kept as a link to its item. The picture is in the text and in the list of files.
  const send = async (client: Client, url: string, name: string, type: string, bytes: Buffer) => ok(await client.post(url, ...multipart(name, type, bytes)));
  const attach = async (client: Client, page: string, name: string, type: string, bytes: Buffer) =>
    (await send(client, `/api/pages/${page}/attachments`, name, type, bytes)).attachment.id as string;
  const picture = await attach(admin, leak, "drip.png", "image/png", image);
  const manual = await attach(alice, leak, "manual.txt", "text/plain", Buffer.from("How to change a washer\n"));
  const mistaken = await attach(alice, leak, "wrong.txt", "text/plain", Buffer.from("Not this one\n"));
  const receipt = await attach(admin, leak, "washer.txt", "text/plain", Buffer.from("One washer\n"));
  ok(await alice.patch(`/api/pages/${leak}/attachments/${manual}`, { filename: "Manual of the tap.txt" }));
  ok(await alice.delete(`/api/pages/${leak}/attachments/${mistaken}`));
  ok(await admin.patch(`${ticketsUrl}/rows/${leak}`, { values: { [proof]: [{ id: receipt, name: "washer.txt" }] } }));
  const inText = { type: "image", attrs: { src: `/api/attachments/${picture}` } };
  await writeContent(app.collab, app.db, leak, doc(paragraph(text("Seen while building "), linkTo(shelf), text(", not "), linkTo(pond)), inText));

  // Comments: marks, a mention, a link to an item, a picture in the words and a file below them, one of files alone, one changed,
  // one that somebody with full access deleted, and a file whose comment was never sent
  const talk = `/api/pages/${leak}/comments`;
  const commentFile = async (client: Client, name: string, type: string, bytes: Buffer) =>
    (await send(client, `${talk}/files`, name, type, bytes)).file.id as string;
  const [shot, log, photo] = [
    await commentFile(alice, "shot.png", "image/png", image),
    await commentFile(alice, "log.txt", "text/plain", Buffer.from("drip drip\n")),
    await commentFile(admin, "under-the-sink.png", "image/png", image),
  ];
  const said = `**Still** drips, *every* \`2 s\`, <@${id.admin}>:\n\n- see [@](/page/${shelf})\n- and ![@](/api/comments/files/${shot})\n\n> Turn it off`;
  const { thread: dripping } = ok(await alice.post(talk, { body: said, format: "markdown", files: [shot, log] }));
  const firstComment = dripping.comments[0].id as string;
  const reply = (client: Client, body: object) => client.post(`/api/comments/threads/${dripping.id}/replies`, body);
  ok(await reply(admin, { body: "", files: [photo] }));
  const { thread: withReply } = ok(await reply(editor, { body: "I have a washer", format: "markdown" }));
  ok(await editor.patch(`/api/comments/${withReply.comments[2].id}`, { body: "I have **two** washers" }));
  const { thread: shouted } = ok(await editor.post(talk, { body: "**No marks**, just as it is" }));
  const { thread: unwanted } = ok(await editor.post(talk, { body: "Posted here by mistake" }));
  ok(await admin.delete(`/api/comments/${unwanted.comments[0].id}`));
  const unsent = await commentFile(alice, "unsent.txt", "text/plain", Buffer.from("Never sent\n"));
  for (const [client, sign] of [
    [admin, "thumbs_up"],
    [editor, "thumbs_up"],
    [editor, "eyes"],
  ] as const)
    ok(await client.put(`/api/comments/${firstComment}/reactions/${sign}`, undefined));
  ok(await admin.put(`/api/comments/${shouted.comments[0].id}/reactions/rocket`, undefined));
  ok(await admin.delete(`/api/comments/${shouted.comments[0].id}/reactions/rocket`));

  // Who watches: by themselves, added by somebody, and one who stopped. Then what they are told of.
  ok(await admin.post(`/api/pages/${leak}/watch/people`, { userIds: [id.reader] }));
  ok(await editor.put(`/api/pages/${fence}/watch`, { watching: true }));
  ok(await editor.put(`/api/pages/${leak}/watch`, { watching: false }));
  ok(await alice.put(`/api/pages/${plan}/watch`, { watching: false }));
  await editTicket(admin, leak, { [who]: [id.alice], [until]: { start: "2030-03-01", end: null } });
  await editTicket(editor, shelf, { [state]: "doing", [until]: { start: "2030-04-01", end: null } });
  await editTicket(admin, fence, { [state]: "open" });
  const csv = "Name,State,Responsible\nBuy soil,Open,Alice\nDig,Open,Alice\nSow,Someday,Alice";
  ok(await admin.post(`${ticketsUrl}/import`, { csv, createColumns: false }));
  // The five minutes that a notice waits are over, and for the rest of this file too.
  await app.eventDelivery.idle();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + NOTICE_WAIT + 1000, shouldAdvanceTime: true });
  await app.notices.tick();
  await app.eventDelivery.idle();
  await app.mailer.idle();
  const noticesOf = async (client: Client, list = "open") =>
    (ok(await client.get(`/api/notices?list=${list}`)).groups as { notices: { id: string; kind: string }[] }[]).flatMap(({ notices }) => notices);
  const hers = await noticesOf(alice);
  expect(new Set(hers.map(({ kind }) => kind))).toEqual(new Set(["assigned", "entered", "status", "comment", "reply", "page_mention", "reaction"]));
  const pick = (kind: string) => hers.find((notice) => notice.kind === kind)!.id;
  ok(await alice.post("/api/notices/read", { ids: [pick("entered")] }));
  ok(await alice.post("/api/notices/done", { ids: [pick("status")] }));
  ok(await alice.post("/api/notices/later", { ids: [pick("reaction")], until: "2030-01-01T09:00:00.000Z" }));
  // One that still waits when the server is upgraded.
  await editTicket(editor, leak, { [state]: "doing" });
  await app.eventDelivery.idle();
  expect(app.db.$client.prepare("SELECT count(*) FROM notifications WHERE delivered_at IS NULL").pluck().get()).toBeGreaterThan(0);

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
    Object.entries({ admin, alice, editor, reader, linked, disabled, leaver, guest, founder, mate, moved, applicant, greta, visitor }).map(([name, client]) => [
      name,
      client.cookie,
    ]),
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
  // How this release reads what is new in it
  const reads = new Client(again);
  const read = async (name: keyof typeof cookies, url: string) => {
    reads.cookie = cookies[name]!;
    return ok(await reads.get(url));
  };
  const documents: Record<string, string> = {};
  for (const page of [imported.outline, imported.language, imported.gallery, imported.broken, formatted, braceRow, copied, embeds])
    documents[page] = JSON.stringify((await read("admin", `/api/pages/${page}/content`)).content);
  const databases: Record<string, unknown> = {};
  for (const [name, list] of [
    ["admin", imported.stock],
    ["admin", ideas],
    ["greta", places],
  ] as const) {
    const { database } = await read(name, `/api/databases/${list}`);
    databases[list] = {
      reader: name,
      columns: database.properties.map((column: { id: string; name: string; type: string }) => [column.id, column.name, column.type]),
      rows: database.rows.map((made: { id: string; title: string; values: object }) => [made.id, made.title, made.values]),
    };
  }
  // The tracker: its columns, views, templates and rows, and which rows each saved view shows to whom
  const answers: { reader: string; url: string; answer: object }[] = [];
  for (const url of [projects, sprints, issues, `${issues}?page=${standup}&block=${placed.blockId}`].map((list) => `/api/databases/${list}`)) {
    const { properties, views, rows, templates, defaultTemplateId, related, people } = (await read("admin", url)).database;
    answers.push({ reader: "admin", url, answer: { properties, views, rows, templates, defaultTemplateId, related, people } });
  }
  answers.push({ reader: "admin", url: `/api/databases/${issues}/automations`, answer: await read("admin", `/api/databases/${issues}/automations`) });
  const shown: { reader: string; view: string; rows: string[] }[] = [];
  for (const reader of ["admin", "alice"] as const) {
    reads.cookie = cookies[reader]!;
    for (const view of [...views, ...linkedViews]) {
      const { rows } = ok(await reads.post(`/api/databases/${issues}/query`, { viewId: view })) as { rows: { id: string }[] };
      shown.push({ reader, view, rows: rows.map((made) => made.id) });
    }
  }
  const tracker = {
    projects,
    issues,
    rows: { website, tablet, firstSprint, nextSprint, signIn, layout, checks, crash, someday, dropped, binned },
    columns: {
      prefixed,
      numbered,
      status: issueStatus,
      kind,
      labels,
      due,
      closed,
      project,
      sprint,
      parent,
      children,
      blockedBy,
      blocks,
      keyText,
      points,
      finish,
    },
    projectIssues,
    template: bugTemplate,
    automation: whenDone,
    answers,
    shown,
  };
  // The items, their keys, their order and what was written down of their changes
  const readings: { reader: string; url: string; answer: object }[] = [];
  const items = { early, loose, header, wanderer, offline, copyOf, brought };
  const noteAs = async (reader: "admin" | "visitor", url: string, pick: (answer: any) => object = (answer) => answer) =>
    void readings.push({ reader, url, answer: pick(await read(reader, url)) });
  for (const url of [workUrl, `${workUrl}?page=${onWebsite.pageId}&block=${onWebsite.blockId}`, `/api/databases/${products}`])
    await noteAs("admin", url, ({ database: { properties, views, rows, related, people, presentation } }) => ({
      database: { properties, views, rows, related, people, presentation },
    }));
  await noteAs("admin", `${workUrl}/presentation`);
  // The columns are in the answers above.
  for (const made of Object.values(items)) await noteAs("admin", `${workUrl}/rows/${made}`, ({ properties: _, ...rest }) => rest);
  await noteAs("visitor", `${workUrl}/rows/${header}`);
  const keys: Record<string, { id: string; shown: string; current: boolean }> = {};
  for (const key of ["WEB-1", "TASK-1", "APP-15", "GEN-1", "TASK-2", "WEB-2", "APP-14", "WEB-3", "APP-1", "WEB-4", "APP-12"]) {
    const { matches } = await read("admin", `/api/items/by-key/${key}`);
    expect(matches, key).toHaveLength(1);
    keys[key] = { id: matches[0].id, shown: matches[0].shown, current: matches[0].current };
  }
  const orders: Record<string, string[]> = {};
  reads.cookie = cookies.admin!;
  for (const [name, viewId] of Object.entries(workViews))
    orders[name] = (ok(await reads.post(`${workUrl}/query`, { viewId })).rows as { id: string }[]).map((made) => made.id);
  const changes = changesOfDatabase(db, id.admin!, work);
  const published = ok(await new Client(again).get(`/api/public/${board}/databases/${work}`)).database;
  const itemFacts = {
    work,
    products: { id: products, key: productKey, website: web2, app: app2, handbook },
    items: { ...items, inTrash },
    columns: { ref, product: ofProduct, type: sort, severity, owner, size, stage, doneBy, link },
    views: workViews,
    place: onWebsite,
    readings,
    keys,
    orders,
    changes,
    since: recordedSince(db, work),
    published: { token: board, properties: published.properties, rows: published.rows },
    ipad: { cursor: workCopy.cursor, frames: copiedItems, command: onIpad, outcomes: ipadOutcomes },
  };
  // The tickets: their pages, files, comments, watchers and notices
  const ticketReadings: { reader: string; url: string; answer: object }[] = [];
  const noteTicket = async (reader: "admin" | "alice" | "editor" | "reader", url: string, pick: (answer: any) => object = (answer) => answer) =>
    void ticketReadings.push({ reader, url, answer: pick(await read(reader, url)) });
  for (const made of [tickets, efforts]) {
    await noteTicket("admin", `/api/databases/${made}`, ({ database: { properties, views, rows, related, people, presentation } }) => ({
      database: { properties, views, rows, related, people, presentation },
    }));
    await noteTicket("admin", `/api/databases/${made}/presentation`);
  }
  await noteTicket("admin", `${ticketsUrl}?page=${kitchen}&section=${ofEffortPage.blockId}`, ({ database: { views, rows } }) => ({
    database: { views, rows },
  }));
  await noteTicket("admin", "/api/items/by-keys?keys=KIT-1,KIT-2,GRD-1,TKT-1,NONE-1");
  for (const made of Object.values(ticketIds)) await noteTicket("admin", `/api/pages/${made}/activity`);
  for (const about of ["content", "links", "comments", "comments/links", "attachments", "activity", "watch"])
    for (const reader of ["alice", "reader"] as const) await noteTicket(reader, `/api/pages/${leak}/${about}`);
  await noteTicket("alice", `/api/pages/${shelf}/backlinks`);
  for (const reader of ["admin", "alice", "editor", "reader"] as const) {
    for (const list of ["open", "later", "done"]) await noteTicket(reader, `/api/notices?list=${list}`);
    for (const url of ["/api/notices/count", "/api/account/watching", "/api/account/watched-views"]) await noteTicket(reader, url);
    await noteTicket(reader, "/api/account/email", ({ prefs }) => ({ prefs }));
  }
  const ticketOrders: Record<string, string[]> = {};
  reads.cookie = cookies.admin!;
  for (const [name, viewId] of Object.entries({ notClosed: ticketViews.notClosed, byCategory: ticketViews.byCategory }))
    ticketOrders[name] = (ok(await reads.post(`${ticketsUrl}/query`, { viewId })).rows as { id: string }[]).map((made) => made.id);
  const ticketFacts = {
    tickets,
    efforts: { id: efforts, garden, kitchen },
    items: ticketIds,
    columns: { nr, state, who, until, kind: sortOf, effort: ofEffort, steps, proof },
    views: ticketViews,
    section: ofEffortPage,
    documents: { tickets: ticketPages, efforts: effortPages },
    files: { picture, manual, receipt },
    comments: { thread: dripping.id, first: firstComment, files: { shot, log, photo }, unsent },
    readings: ticketReadings,
    orders: ticketOrders,
  };
  const news = {
    tickets: ticketFacts,
    items: itemFacts,
    imported,
    formatted,
    settled: settled.id,
    ideas: { id: ideas, row: braceRow, copied, braces, automation: automation.id, columns: { byVariable, byFormula, editedAt, editedBy, copy } },
    embeds: { page: embeds, site },
    places,
    icon,
    tracker,
    documents,
    databases,
  };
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
    users: {
      ...id,
      guest: db.$client.prepare("SELECT id FROM users WHERE email = ?").pluck().get(guestMail),
      visitor: db.$client.prepare("SELECT id FROM users WHERE email = ?").pluck().get(visitorMail),
    },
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
    studio: {
      id: studio,
      space: studioSpace,
      group: crew,
      staged,
      policy: teamPolicy,
      accountPolicy,
      provisioning,
      key: teamKey.secret,
      waiting,
      draft,
      draftRequest,
      roadmap: { id: roadmap.id, row: idea, budget, evidence, file: fileUpload.attachmentId, publicView, link: chosen },
      guide,
      backup,
    },
    ssoIdentity: identity,
    oauth: { clientId, access: oauth.access_token, refresh: oauth.refresh_token },
    news,
    access,
  };
  await again.close();
  db.$client.pragma("wal_checkpoint(TRUNCATE)");
  const empty = (
    db.$client.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[]
  ).filter((name) => !db.$client.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get());
  console.info(`Tables without a row: ${empty.join(", ")}`);
  db.$client.close();
  vi.useRealTimers();
  await idp.close();
  fs.rmSync(path.join(output, "files"), { recursive: true, force: true });
  for (const folder of ["uploads", "avatars", "icons"]) fs.cpSync(path.join(dataDir, folder), path.join(output, "files", folder), { recursive: true });
  fs.copyFileSync(path.join(dataDir, "nibloft.db.mobile-generation"), path.join(output, "nibloft.db.mobile-generation"));
  fs.writeFileSync(path.join(output, "nibloft.db.gz"), gzipSync(fs.readFileSync(path.join(dataDir, "nibloft.db")), { level: 9 }));
  fs.writeFileSync(path.join(output, "facts.json"), JSON.stringify(facts, null, 2) + "\n");
});

function zip(entries: Record<string, string | Buffer>) {
  const archive = new yazl.ZipFile();
  for (const [name, data] of Object.entries(entries)) archive.addBuffer(Buffer.from(data as string), name);
  archive.end();
  return buffer(archive.outputStream);
}

function uuidv7(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}

/** What the AI provider answers: a price, then an answer. */
function aiAnswer(route: string, body: Record<string, string>) {
  if (route === "/v1/requests")
    return Response.json({
      quoteId: body.quoteId,
      status: "settled",
      usage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 4 },
      answer: "A made-up answer.",
    });
  const price = {
    quoteId: randomUUID(),
    confirmation: "made-up confirmation",
    model: body.model,
    expiresAt: Date.now() + 60_000,
    inputTokenUpperBound: 80,
    outputTokenLimit: 20,
    maxCredits: 3,
    customerRate: { id: "fixture-rate", perMillion: { input: 1, cachedInput: 0, output: 2 } },
  };
  return Response.json(price, { status: 201 });
}

/** Types a toggle, a callout, code and a repeating to-do with the iPad's own editor model. One update for each edit. */
function editOnIpad(update: string | null, user: { id: string; name: string }) {
  const typed = new Y.Doc();
  if (update) Y.applyUpdate(typed, Buffer.from(update, "base64url"));
  const updates: Uint8Array[] = [];
  typed.on("update", (change: Uint8Array) => updates.push(change));
  const model = bindDocument(typed.getXmlFragment("default"), { user, now: Date.now }, { trailingParagraph: true });
  const edit = (intent: EditIntent) => {
    const result = model.apply(intent, model.project().revision);
    if (!result.ok) throw new Error(`${intent.type}: ${result.reason}`);
    return result;
  };
  const all = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...(block.kind === "block" ? all(block.children) : [])]);
  const named = (name: string) => all(model.project().blocks).filter((block) => block.kind !== "opaque-block" && block.name === name);
  const type = (block: Block["ref"], value: string) =>
    edit({ type: "replaceText", range: { from: { block, offset: 0 }, to: { block, offset: 0 } }, text: value });
  const line = (value: string) => {
    const [block] = edit({ type: "insertBlock", blockType: "paragraph" }).inserted;
    type(block!, value);
    return block!;
  };
  edit({ type: "wrapInToggle", block: line("How we work") });
  type(all(named("detailsContent")).find((block) => block.kind === "text-block")!.ref, "Kept in the toggle");
  edit({ type: "wrapInCallout", block: line("Mind the step") });
  edit({ type: "setBlockType", block: line("const answer = 42;"), blockType: "codeBlock" });
  edit({ type: "setBlockAttribute", block: named("codeBlock")[0]!.ref, key: "language", value: "typescript" });
  edit({ type: "convertToList", block: line("Water the plants"), listType: "taskList" });
  edit({ type: "setBlockAttribute", block: named("taskItem")[0]!.ref, key: "repeat", value: "1w:1,4" });
  model.destroy();
  return updates;
}
