/** Notices of features for spaces (feature-notices.ts): who is told, what they chose, and where it shows. */
import type { FeatureNoticeSettings, Locale, Notice, NoticeGroup, NoticeList } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeatureNotice } from "../src/feature-notices.js";
import { aboutWhat, NOTICE_WAIT } from "../src/notices.js";
import { patchPolicy } from "../src/policy.js";
import { Client, inviteUser, usePartialDatabases } from "./helpers.js";
import { prefix } from "./mobile-personal-test-helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
import { makeProbeApp, type Calls } from "./space-feature-fixture.js";

vi.setConfig({ testTimeout: 30_000 });
type Mail = { to: string; subject: string; text: string };
let app: FastifyInstance;
let calls: Calls;
let mails: Mail[];
/** O owns the space, E has a share of project A only, and S of one item. */
let tr: LeakTracker;
/** Belongs to the space, and reads German. */
let mia: Client;
let miaId: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
const settle = async () => {
  await app.eventDelivery.idle();
  await app.mailer.idle();
};
/** The wait is over. */
const give = async () => {
  await settle();
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  await settle();
};
const tell = (pageId: string, userIds: string[], more: Partial<FeatureNotice> = {}, kind = "done") =>
  app.db.transaction((tx) => app.spaceFeatures.notify(tx, "probe", kind, { pageId, userIds, text: (_, locale) => `Said in ${locale}`, ...more }));
const groups = async (by: Client, list: NoticeList = "open") => ok(await by.get(`/api/notices?list=${list}`)).groups as NoticeGroup[];
const inbox = async (by: Client, list?: NoticeList) => (await groups(by, list)).flatMap(({ notices }) => notices) as Notice[];
const texts = async (by: Client) => (await inbox(by)).map(({ text }) => text);
const unread = async (by: Client) => ok(await by.get("/api/notices/count")).unread;
const settings = async (by: Client) => ok<FeatureNoticeSettings>(await by.get("/api/account/feature-notices"));
const choose = (by: Client, channel: string, input: Record<string, unknown>) => by.put(`/api/account/feature-notices/${channel}`, input);
const turn = async (enabled: boolean) => ok(await tr.client.O.patch(`/api/workspaces/${tr.workspaceId}/features/probe`, { enabled }));
const stored = () => app.db.$client.prepare("SELECT count(*) FROM notifications WHERE kind = 'feature'").pluck().get();

beforeEach(async () => {
  calls = { routes: [], rounds: [], delivered: [] };
  mails = [];
  app = await makeProbeApp(calls, undefined, undefined, undefined, { mailSender: async (mail) => void mails.push(mail) });
  tr = await makeLeakTracker(app);
  await tr.followProjects();
  const { O } = tr.client;
  mia = await inviteUser(app, O, { name: "Mia", email: "mia@example.com", password: "password-mia", locale: "de" });
  miaId = await mia.id();
  ok(await O.put(`/api/workspaces/${tr.workspaceId}/members`, { userId: miaId, role: "viewer" }));
  ok(
    await O.put("/api/admin/mail", {
      provider: "smtp",
      from: "Nibloft <nibloft@example.com>",
      smtp: { host: "127.0.0.1", port: 25, security: "none", user: "" },
    }),
  );
  ok(await O.patch("/api/admin/plugins/probe", { enabled: true }));
  await turn(true);
  await pause();
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe("who is told", () => {
  it("only people who can read the item: somebody with one shared project hears nothing of the others", async () => {
    const { E, S, O } = tr.ids;
    for (const page of [tr.page.inA, tr.page.inB, tr.page.none]) tell(page, [E, S, O, miaId, "nobody"]);
    // For those who may not know, nothing was even written down.
    expect(stored()).toBe(1 + 3 + 3);
    await give();
    expect((await groups(tr.client.E)).map(({ pageId }) => pageId)).toEqual([tr.page.inA]);
    expect(await inbox(tr.client.S)).toEqual([]);
    expect((await groups(mia)).map(({ pageId }) => pageId).sort()).toEqual([tr.page.inA, tr.page.inB, tr.page.none].sort());
    expect([await unread(tr.client.E), await unread(mia)]).toEqual([1, 3]);
  });

  it("not who did it, nor somebody who came to the item after it happened", async () => {
    const before = Date.now() - 60_000;
    tell(tr.page.inA, [tr.ids.E, miaId], { actorId: miaId });
    await give();
    expect([await texts(tr.client.E), await texts(mia)]).toEqual([["Said in en"], []]);
    // Somebody who only has a share isn't told names of people they don't know; a member is.
    expect(await inbox(tr.client.E)).toMatchObject([{ kind: "feature", actorName: null, unread: true }]);
    tell(tr.page.inA, [miaId], { actorId: tr.ids.O });
    await give();
    expect(await inbox(mia)).toMatchObject([{ kind: "feature", actorName: "Boris", unread: true }]);
    await pause();
    ok(await tr.client.O.patch(`/api/databases/${tr.page.items}/rows/${tr.page.inB}`, { values: { [tr.column.project]: [tr.page.a] } }));
    tell(tr.page.inB, [tr.ids.E], { at: before });
    await give();
    expect(await inbox(tr.client.E)).toHaveLength(1);
  });

  it("asked again when it is given, and when it is read", async () => {
    const move = async (page: string, project: string) =>
      ok(await tr.client.O.patch(`/api/databases/${tr.page.items}/rows/${page}`, { values: { [tr.column.project]: [project] } }));
    tell(tr.page.plain, [tr.ids.E]);
    tell(tr.page.moved, [tr.ids.E]);
    await move(tr.page.plain, tr.page.b);
    await give();
    expect((await groups(tr.client.E)).map(({ pageId }) => pageId)).toEqual([tr.page.moved]);
    await move(tr.page.moved, tr.page.b);
    expect([await inbox(tr.client.E), await unread(tr.client.E)]).toEqual([[], 0]);
  });

  it("after they left the item and came back, of what happens then, though a notice from before still waited", async () => {
    const say = (text: string) => tell(tr.page.plain, [tr.ids.E], { text: () => text });
    say("Before");
    for (const project of [tr.page.b, tr.page.a])
      ok(await tr.client.O.patch(`/api/databases/${tr.page.items}/rows/${tr.page.plain}`, { values: { [tr.column.project]: [project] } }));
    await pause();
    say("After");
    await give();
    expect(await texts(tr.client.E)).toEqual(["After"]);
  });

  it("nobody where the feature is off: when it tells, or when the notice would be given", async () => {
    tell(tr.page.inA, [miaId]);
    await turn(false);
    tell(tr.page.inB, [miaId]);
    expect(stored()).toBe(1);
    await give();
    expect([await inbox(mia), stored()]).toEqual([[], 0]);
    await turn(true);
    tell(tr.page.inA, [miaId]);
    patchPolicy(app.db, { kind: "instance" }, 0, { features: { plugins: false } });
    await give();
    expect(await inbox(mia)).toEqual([]);
  });

  it("what was given stays when the feature is switched off, and can still be switched off by kind", async () => {
    tell(tr.page.inA, [tr.ids.E]);
    await give();
    await turn(false);
    expect(await texts(tr.client.E)).toEqual(["Said in en"]);
    expect((await settings(tr.client.E)).kinds.map(({ key }) => key)).toEqual(["probe.done"]);
  });
});

describe("what it says", () => {
  it("in the language of each reader, in all there are, as one line of text", async () => {
    const asked: Locale[] = [];
    tell(tr.page.inA, [tr.ids.E, miaId], { text: (t, locale) => (asked.push(locale), `${t("common.untitled")}\n${locale}${"x".repeat(900)}`) });
    expect(asked.sort()).toEqual(["de", "en", "es", "fr", "it"]);
    await give();
    const [[english], [german]] = [await texts(tr.client.E), await texts(mia)];
    expect(english).toMatch(/^Untitled enx+$/);
    expect(german).toMatch(/ dex+$/);
    expect(english!.length).toBeLessThanOrEqual(300);
    expect(asked).toHaveLength(5);
  });

  it("in English, if it was written down before there was the reader's language", async () => {
    ok(await choose(mia, "email", { "probe.done": true }));
    tell(tr.page.inA, [miaId]);
    app.db.$client.exec("UPDATE notifications SET content = json_remove(content, '$.feature.text.de') WHERE kind = 'feature'");
    await give();
    expect([await texts(mia), mails[0]!.subject]).toEqual([["Said in en"], expect.stringContaining("Said in en")]);
  });

  it("nothing isn't a notice, and a kind it didn't name isn't one of its", () => {
    expect(() => tell(tr.page.inA, [miaId], { text: () => " " })).toThrow("has to say something");
    expect(() => tell(tr.page.inA, [miaId], {}, "other")).toThrow("no kind of notice");
    expect(stored()).toBe(0);
  });

  it("the last of several that wait, unless they are about different things or of another kind", async () => {
    const say = (text: string, about?: string, kind?: string) => tell(tr.page.inA, [miaId], { text: () => text, about }, kind);
    say("1 of 3 checks");
    say("2 of 3 checks");
    say("3 of 3 checks");
    say("Another thing", "other");
    say("Late", undefined, "late");
    await give();
    expect((await texts(mia)).sort()).toEqual(["3 of 3 checks", "Another thing", "Late"]);
    // What was given is over: the next is a new one.
    say("Again");
    await give();
    expect(await texts(mia)).toHaveLength(4);
  });

  it("once, in a step of its handler", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    calls.deliver = (delivery) => {
      delivery.once("tell", (tx) =>
        app.spaceFeatures.notify(tx, "probe", "done", { pageId: tr.page.inA, userIds: [miaId], text: () => "Done", at: delivery.event.at }),
      );
      if (delivery.attempt === 1) throw new Error("after that");
    };
    const type = ok(
      await tr.client.O.post(`/api/databases/${tr.page.items}/properties`, { name: "Type", type: "select", config: { options: [{ id: "bug", name: "Bug" }] } }),
    );
    ok(await tr.client.O.put(`/api/databases/${tr.page.items}/properties/${type.property.id}/meaning`, { meaning: ["tracker.type"] }));
    ok(await tr.client.O.patch(`/api/databases/${tr.page.items}/rows/${tr.page.inA}`, { values: { [type.property.id]: "bug" } }));
    await give();
    app.db.$client.exec("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'");
    await give();
    expect([calls.delivered.map(({ attempt }) => attempt), await texts(mia)]).toEqual([[1, 2], ["Done"]]);
  });
});

describe("what people chose", () => {
  it("a kind that is off brings nothing, another does; asked again when it is given", async () => {
    const before = await settings(mia);
    expect(before.kinds).toEqual([
      { key: "probe.done", label: "Probe: Something is done" },
      { key: "probe.late", label: "Probe: Something is late" },
    ]);
    expect(before.prefs).toEqual({ inbox: { "probe.done": true, "probe.late": true }, email: { "probe.done": false, "probe.late": false } });
    const after = ok(await choose(mia, "inbox", { "probe.done": false }));
    expect(after.prefs.inbox).toEqual({ "probe.done": false, "probe.late": true });
    tell(tr.page.inA, [miaId, tr.ids.E]);
    tell(tr.page.inA, [miaId], {}, "late");
    expect(stored()).toBe(2);
    ok(await choose(mia, "inbox", { "probe.late": false }));
    await give();
    expect([await inbox(mia), await texts(tr.client.E)]).toEqual([[], ["Said in en"]]);
  });

  it("by e-mail only who asked for it, in their language, with what the inbox says", async () => {
    ok(await choose(mia, "email", { "probe.done": true }));
    tell(tr.page.inA, [miaId, tr.ids.E]);
    tell(tr.page.inA, [miaId], {}, "late");
    await give();
    expect(mails.map(({ to }) => to)).toEqual(["mia@example.com"]);
    expect(mails[0]!.subject).toContain("Item of A – Said in de");
    expect(mails[0]!.text).toContain(`/page/${tr.page.inA}`);
    expect(await inbox(mia)).toHaveLength(2);
    // For the others, and the other kind, there wasn't even work to do.
    expect(app.db.$client.prepare("SELECT count(*) FROM event_deliveries WHERE handler = 'notice-mail'").pluck().get()).toBe(1);
  });

  it("no e-mail if it was switched off, or the feature was, between the inbox and the e-mail", async () => {
    ok(await choose(mia, "email", { "probe.done": true }));
    for (const change of [async () => ok(await choose(mia, "email", { "probe.done": false })), () => turn(false)]) {
      ok(await choose(mia, "email", { "probe.done": true }));
      tell(tr.page.inA, [miaId]);
      await settle();
      const given = app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
      await given;
      // The line for the e-mail is there, and hasn't been looked at.
      app.db.$client.exec("UPDATE event_deliveries SET next_at = next_at + 60000 WHERE handler = 'notice-mail' AND state = 'waiting'");
      expect(app.db.$client.prepare("SELECT count(*) FROM event_deliveries WHERE handler = 'notice-mail' AND state = 'waiting'").pluck().get()).toBe(1);
      await change();
      app.db.$client.exec("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'");
      await settle();
      expect(mails).toEqual([]);
    }
  });

  it("nobody is offered kinds of a feature they have nothing to do with, or can set them", async () => {
    // E has a share and isn't in the space: nothing says that it uses this feature, until they are told something.
    expect((await settings(tr.client.E)).kinds).toEqual([]);
    ok(await choose(tr.client.E, "inbox", { "probe.done": false }), 404);
    tell(tr.page.inA, [tr.ids.E]);
    expect((await settings(tr.client.E)).kinds).toEqual([]);
    await give();
    expect((await settings(tr.client.E)).kinds.map(({ key }) => key)).toEqual(["probe.done"]);
    ok(await choose(tr.client.E, "inbox", { "probe.done": false }));
    ok(await choose(mia, "inbox", { "probe.other": false }), 404);
    ok(await choose(mia, "push", { "probe.done": false }), 404);
    ok(await choose(mia, "inbox", { "probe.done": 1 }), 400);
    for (const answer of [await new Client(app).get("/api/account/feature-notices"), await choose(new Client(app), "inbox", {})]) ok(answer, 401);
    await turn(false);
    expect((await settings(mia)).kinds).toEqual([]);
  });
});

describe("where it shows", () => {
  it("in the inbox like all others: read, later, done", async () => {
    tell(tr.page.inA, [tr.ids.E]);
    await give();
    const [notice] = await inbox(tr.client.E);
    ok(await tr.client.E.post("/api/notices/later", { ids: [notice!.id], until: new Date(Date.now() + 3_600_000).toISOString() }));
    expect([await inbox(tr.client.E), (await inbox(tr.client.E, "later")).length]).toEqual([[], 1]);
    ok(await tr.client.E.post("/api/notices/done", { ids: [notice!.id] }));
    expect([await unread(tr.client.E), (await inbox(tr.client.E, "done")).map(({ text }) => text)]).toEqual([0, ["Said in en"]]);
  });

  it("on an iPad, with the words and without anything that needs a newer app; and it is no push", async () => {
    tell(tr.page.inA, [tr.ids.E]);
    tell(tr.page.inB, [tr.ids.E]);
    await give();
    const answer = await app.inject({
      method: "POST",
      url: `${prefix}/snapshot`,
      headers: await tr.device("E"),
      payload: { limit: 100, includeNotices: true },
    });
    const frames = ok(answer)
      .changes.map(({ frame }: { frame: { kind: string } }) => frame)
      .filter(({ kind }: { kind: string }) => kind === "notice");
    expect(frames).toMatchObject([{ pageId: tr.page.inA, value: { kind: "feature", text: "Said in en", read: false } }]);
    expect(aboutWhat({ feature: { key: "probe.done", text: {} as never } })).toEqual([]);
  });
});
