import { LOCALES, setLocaleResolver, t, type AccountDeletionInfo, type AuditEvent } from "@nibloft/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountDeletionDetails, teamDecisions, type TeamChoices } from "../src/components/AdminUserDeletion";
import { auditDetails } from "../src/pages/AuditLogAdmin";
import { change, expand, field, find, must, text } from "./machineKeysTree";

vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));

const ann = { id: "ann", name: "Ann", email: "ann@example.test" };
const bob = { id: "bob", name: "Bob", email: "bob@example.test" };
const noor = { id: "noor", name: "Noor", email: "noor@example.test", role: "member" as const };
const none: AccountDeletionInfo = { spaceCount: 0, blockingSpaces: [], teams: [] };
const passed: AccountDeletionInfo["teams"][number] = {
  id: "research",
  name: "Research",
  needsOwner: true,
  spaces: [{ id: "drafts", name: "Drafts" }],
  nextOwners: [ann, bob],
  keptBecause: null,
};
const alone: AccountDeletionInfo["teams"][number] = {
  id: "solo",
  name: "Solo",
  needsOwner: true,
  spaces: [{ id: "notes", name: "Notes" }],
  nextOwners: [],
  keptBecause: null,
};

/** The details as the dialog holds them, operated through their inputs. */
function mount(info: AccountDeletionInfo, user: { name: string; role: "admin" | "member" } = noor) {
  let choices: TeamChoices = {};
  const choose = (id: string, choice: string | true | undefined) => {
    const { [id]: _, ...others } = choices;
    choices = choice === undefined ? others : { ...others, [id]: choice };
  };
  return {
    ui: () => expand(<AccountDeletionDetails user={{ ...noor, ...user }} info={info} choices={choices} choose={choose} />),
    decisions: () => teamDecisions(info, choices),
  };
}

const checkbox = (items: ReturnType<typeof expand>) => must(items, (el) => el.tag === "input" && el.props.type === "checkbox", "checkbox");

afterEach(() => setLocaleResolver(() => "en"));

describe.each(LOCALES)("in %s", (locale) => {
  it("names the person, what goes and what stays", () => {
    setLocaleResolver(() => locale);
    const plain = text(mount(none).ui());
    expect(plain).toContain("Noor");
    for (const key of ["admin.deleteGoes", "admin.deleteGoesWork", "admin.deleteStays"] as const) expect(plain).toContain(t(key));
    expect(plain).not.toContain(t("admin.deleteGoesSpaces", { count: 0 }));
    expect(plain).not.toContain(t("admin.deleteGoesKeys"));
    const more = text(mount({ ...none, spaceCount: 2 }, { name: "Noor", role: "admin" }).ui());
    expect(more).toContain(t("admin.deleteGoesSpaces", { count: 2 }));
    expect(more).toContain(t("admin.deleteGoesKeys"));
    expect(more).not.toMatch(/[{}]/);
  });

  it("names the team and its spaces in each choice, and links the explanation to its control", () => {
    setLocaleResolver(() => locale);
    const ui = mount({ ...none, teams: [passed, alone] }).ui();
    const select = field(ui, t("admin.deleteNextOwner", { team: "Research" }));
    const box = checkbox(ui);
    for (const [control, space] of [
      [select, "Drafts"],
      [box, "Notes"],
    ] as const) {
      expect(text(must(ui, (el) => el.props.id === control.props["aria-describedby"], "explanation"))).toContain(space);
    }
    expect(text(must(ui, (el) => el.tag === "label" && el.props.htmlFor === box.props.id, "label"))).toContain("Solo");
    expect(text(ui)).not.toMatch(/[{}]|admin\.|error\./);
  });
});

it("needs a next owner for each team that has other members", () => {
  const m = mount({ ...none, teams: [passed] });
  expect(m.decisions()).toBeNull();
  const label = t("admin.deleteNextOwner", { team: "Research" });
  expect(field(m.ui(), label).children.map(text)).toEqual([t("admin.deleteChooseOwner"), "Ann (ann@example.test)", "Bob (bob@example.test)"]);
  change(field(m.ui(), label), "bob");
  expect(field(m.ui(), label).props.value).toBe("bob");
  expect(m.decisions()).toEqual([{ teamId: "research", nextOwnerId: "bob" }]);
  change(field(m.ui(), label), "");
  expect(m.decisions()).toBeNull();
});

it("needs a tick to delete a team nobody else is in", () => {
  const m = mount({ ...none, teams: [alone] });
  expect(m.decisions()).toBeNull();
  checkbox(m.ui()).props.onChange({ target: { checked: true } });
  expect(checkbox(m.ui()).props.checked).toBe(true);
  expect(m.decisions()).toEqual([{ teamId: "solo", deleteTeam: true }]);
  checkbox(m.ui()).props.onChange({ target: { checked: false } });
  expect(m.decisions()).toBeNull();
});

it("speaks of the spaces only when the team keeps another owner", () => {
  const ui = text(mount({ ...none, teams: [{ ...passed, needsOwner: false }] }).ui());
  expect(ui).toContain(t("admin.deleteNextSpaceOwner", { team: "Research" }));
  expect(ui).not.toContain(t("admin.deleteNextOwner", { team: "Research" }));
});

it.each([
  ["members", "error.deleteTeamMembers"],
  ["shared", "error.deleteTeamShared"],
] as const)("says why a team can't go (%s) and offers no choice", (keptBecause, key) => {
  const m = mount({ ...none, teams: [{ ...alone, keptBecause }] });
  expect(text(m.ui())).toContain(t(key, { team: "Solo" }));
  expect(find(m.ui(), (el) => ["input", "select"].includes(el.tag))).toBeUndefined();
  expect(teamDecisions({ ...none, teams: [{ ...alone, keptBecause }] }, { solo: true })).toBeNull();
});

it("names the shared spaces that keep the account", () => {
  const m = mount({
    ...none,
    blockingSpaces: [
      { id: "a", name: "Book club" },
      { id: "b", name: "Family" },
    ],
  });
  expect(text(m.ui())).toContain("Book club, Family");
  expect(m.decisions()).toBeNull();
});

it("drops a choice that is no longer possible, and sends an empty list without teams", () => {
  const teams = [{ ...passed, nextOwners: [ann] }];
  expect(teamDecisions({ ...none, teams }, { research: "bob" })).toBeNull();
  expect(teamDecisions({ ...none, teams }, { research: true })).toBeNull();
  expect(teamDecisions(none, { research: "bob" })).toEqual([]);
});

it("says in the activity log who took over and which teams went", () => {
  const event = { action: "account.deleted", details: { spacesDeleted: 2, newOwners: ["Research: Bob <bob@example.test>"], teamsDeleted: ["Solo"] } };
  expect(auditDetails(event as unknown as AuditEvent)).toEqual([
    t("audit.detail.newOwners", { value: "Research: Bob <bob@example.test>" }),
    t("audit.detail.teamsDeleted", { value: "Solo" }),
  ]);
});
