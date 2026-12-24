import { LOCALES, setLocaleResolver, t, type BackupSchedule } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/lib/api";
import { BackupsAdmin } from "../src/pages/BackupsAdmin";
import { change, expand, field, find, must, submit, text } from "./machineKeysTree";

/** Just enough of React's state and effects to call the page as a function, and of the query cache to feed it. */
const page = vi.hoisted(() => ({ slots: [] as unknown[], next: 0, effects: [] as (() => void)[], data: null as unknown }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const at = page.next++;
    if (!(at in page.slots)) page.slots[at] = typeof initial === "function" ? initial() : initial;
    return [page.slots[at], (to: unknown) => (page.slots[at] = typeof to === "function" ? to(page.slots[at]) : to)];
  },
  useEffect: (run: () => void, deps: unknown[]) => {
    const at = page.next++;
    const last = page.slots[at] as unknown[] | undefined;
    if (!last || deps.some((dep, i) => dep !== last[i])) page.effects.push(run);
    page.slots[at] = deps;
  },
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: () => ({ data: page.data, isSuccess: true }),
  useQueryClient: () => ({ setQueryData: (_key: unknown, data: unknown) => (page.data = data), invalidateQueries: async () => {} }),
}));
vi.mock("../src/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/api")>()), api: vi.fn() }));
// The editor needs a document as soon as it is loaded.
vi.mock("../src/editor/nodes", () => ({ formatSize: String }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));

const URL = "https://dav.example.test/files/boris/Nibloft";
const settings = { enabled: true, frequency: "daily", weekday: 1, time: "03:00", timeZone: "Europe/Paris", keep: 7 } as const;
const saved: BackupSchedule = {
  ...settings,
  destination: { type: "webdav", url: URL, username: "boris", hasPassword: true },
  nextRunAt: null,
  lastRunAt: null,
  lastError: null,
  lastName: null,
  lastSize: null,
};

/** The page as it is now, after the effects of its last change. */
function ui() {
  for (;;) {
    page.next = 0;
    const tree = expand(<BackupsAdmin />);
    if (!page.effects.length) return tree;
    for (const run of page.effects.splice(0)) run();
  }
}
function open(schedule: BackupSchedule | null = saved) {
  page.slots = [];
  page.data = schedule;
}
const type = (label: string, value: string) => change(field(ui(), label), value);
const choose = (label: string) =>
  change(
    must(ui(), (el) => el.tag === "label" && text(el) === label, label).children.find((c) => typeof c !== "string")!,
    true,
  );
/** Submits the form, answered by the server with `answer`, and returns the destination it was sent. */
async function save(answer: BackupSchedule | ApiError) {
  vi.mocked(api).mockImplementationOnce(async () => {
    if (answer instanceof ApiError) throw answer;
    return { schedule: answer };
  });
  submit(must(ui(), (el) => el.tag === "form", "form"));
  await vi.waitFor(() => expect(find(ui(), (el) => el.tag === "button" && el.props.type === "submit")?.props.disabled).toBe(false));
  const [url, request] = vi.mocked(api).mock.lastCall!;
  expect([url, request?.method]).toEqual(["/admin/backups/schedule", "PUT"]);
  return request!.body as { destination: object };
}
/** What the password input says about the saved one. */
function password() {
  const tree = ui();
  const { placeholder, required } = field(tree, t("backup.password")).props;
  return { keeps: placeholder === t("backup.passwordKept"), required: !!required, asks: text(tree).includes(t("backup.passwordAgain")) };
}
const KEPT = { keeps: true, required: false, asks: false };
const ASKED = { keeps: false, required: true, asks: true };
const MISSING = { keeps: false, required: true, asks: false };
const TYPED = { keeps: false, required: false, asks: false };

beforeEach(() => open());
afterEach(() => {
  vi.mocked(api).mockReset();
  setLocaleResolver(() => "en");
});

it("keeps the saved password while the folder and user stay the same, and leaves it out of the request", async () => {
  expect(password()).toEqual(KEPT);
  type(t("backup.time"), "05:00");
  type(t("backup.url"), ` ${URL}/ `);
  type(t("backup.username"), " boris ");
  expect(password()).toEqual(KEPT);
  const destination = { type: "webdav", url: `${URL}/`, username: "boris" } as const;
  expect(await save({ ...saved, time: "05:00", destination: { ...destination, hasPassword: true } })).toEqual({ ...settings, time: "05:00", destination });
  expect(text(ui())).toContain(t("backup.saved"));
  expect(password()).toEqual(KEPT);
});

it.each([
  ["backup.url", "https://other.example.test/files/boris/Nibloft", URL],
  ["backup.url", "https:", URL],
  ["backup.username", "someone-else", "boris"],
] as const)("asks for the password again when %s becomes %s, until it is typed or the change undone", (label, value, original) => {
  type(t(label), value);
  expect(password()).toEqual(ASKED);
  type(t(label), original);
  expect(password()).toEqual(KEPT);
  type(t(label), value);
  type(t("backup.password"), "synthetic");
  expect(password()).toEqual(TYPED);
});

it("needs a password for a first WebDAV folder, and for one after a server folder", () => {
  for (const schedule of [null, { ...saved, destination: { type: "folder", path: "/backups" } } satisfies BackupSchedule]) {
    open(schedule);
    choose(t("backup.webdav"));
    expect(password()).toEqual(MISSING);
  }
  // Looking at the other choice changes nothing.
  open();
  choose(t("backup.folder"));
  expect(find(ui(), (el) => el.props.type === "password")).toBeUndefined();
  choose(t("backup.webdav"));
  expect(password()).toEqual(KEPT);
});

it("asks when the server refuses what this page thought it would keep, and keeps what was typed", async () => {
  type(t("backup.time"), "05:00");
  await save(new ApiError(400, "password_required", "Refused by the server"));
  expect(text(ui())).toContain("Refused by the server");
  expect(password()).toEqual(ASKED);
  expect(field(ui(), t("backup.time")).props.value).toBe("05:00");

  type(t("backup.password"), "synthetic");
  expect(password()).toEqual(TYPED);
  expect((await save({ ...saved, time: "05:00" })).destination).toMatchObject({ url: URL, password: "synthetic" });
  expect(text(ui())).not.toContain("Refused by the server");
  expect(password()).toEqual(KEPT);
});

it("doesn't ask after another error", async () => {
  await save(new ApiError(500, "internal", "Not saved"));
  expect(text(ui())).toContain("Not saved");
  expect(password()).toEqual(KEPT);
});

it("doesn't leave a password it saved in the form for the next destination", async () => {
  type(t("backup.password"), "synthetic");
  await save(saved);
  type(t("backup.url"), "https://other.example.test/files/boris/Nibloft");
  expect(field(ui(), t("backup.password")).props.value).toBe("");
  expect(password()).toEqual(ASKED);
});

it("asks in every language", () => {
  const texts = LOCALES.map((locale) => {
    setLocaleResolver(() => locale);
    open();
    type(t("backup.username"), "someone-else");
    expect(password()).toEqual(ASKED);
    return t("backup.passwordAgain");
  });
  expect(new Set(texts).size).toBe(LOCALES.length);
});
