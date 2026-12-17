import { expect, it } from "vitest";
import { accountSectionIds, moveSelection, parseSection, resolveSection, shownSection, visibleSections, type SectionAccess } from "./accountSections";

const member: SectionAccess = { signedIn: true, guest: false, canImport: true, canManageAgents: true };
const ids = (access: SectionAccess) => visibleSections(access).map(({ id }) => id);

it("lists the web's sections in the web's order, with the iPad-only ones placed beside them", () => {
  expect(ids(member)).toEqual([
    "profile",
    "security",
    "language",
    "appearance",
    "reading",
    "emails",
    "capture",
    "notifications",
    "offline",
    "import",
    "agents",
    "about",
    "delete",
  ]);
  expect(visibleSections(member).map(({ label }) => label)).toEqual([
    "account.profile",
    "account.nav.security",
    "account.language",
    "account.appearance",
    "reading.title",
    "account.emails",
    "capture.capture",
    "mobilePush.title",
    "mobileDownloads.title",
    "account.import",
    "account.nav.agents",
    "credits.about",
    "account.danger",
  ]);
  expect(new Set(visibleSections(member).map(({ symbol }) => symbol)).size).toBe(accountSectionIds.length);
});

it("hides what a guest, an unsupported server or no account cannot use", () => {
  expect(ids({ ...member, guest: true })).toEqual(ids(member).filter((id) => id !== "capture" && id !== "import" && id !== "agents"));
  expect(ids({ ...member, canImport: false })).not.toContain("import");
  expect(ids({ ...member, canManageAgents: false })).not.toContain("agents");
  expect(ids({ signedIn: false, guest: true, canImport: true, canManageAgents: true })).toEqual(["about"]);
});

it("opens the first section unless a link or the person chose another", () => {
  const sections = visibleSections(member);
  expect(resolveSection(sections, undefined)).toBe("profile");
  expect(resolveSection(sections, "offline")).toBe("offline");
  // A section that is not listed (a guest following a link to Import) falls back to the first, as on the web.
  expect(resolveSection(visibleSections({ ...member, guest: true }), "import")).toBe("profile");
  expect(parseSection("offline")).toBe("offline");
  expect(parseSection("nope")).toBeUndefined();
  expect(parseSection(undefined)).toBeUndefined();
});

it("keeps the selection across rotation and shows the list first in a compact window", () => {
  const sections = visibleSections(member);
  expect(shownSection(sections, undefined, false)).toBe("profile");
  expect(shownSection(sections, undefined, true)).toBeUndefined();
  // Chosen in a wide window, still shown after the window becomes compact, and back.
  expect(shownSection(sections, "appearance", false)).toBe("appearance");
  expect(shownSection(sections, "appearance", true)).toBe("appearance");
  // A section that went away: the first in a wide window, the list in a compact one.
  const signedOut = visibleSections({ signedIn: false, guest: true, canImport: false, canManageAgents: false });
  expect(shownSection(signedOut, "appearance", false)).toBe("about");
  expect(shownSection(signedOut, "appearance", true)).toBeUndefined();
});

it("moves the selection with the arrow keys, Home and End, without wrapping", () => {
  const sections = visibleSections(member);
  expect(moveSelection(sections, "profile", "ArrowDown")).toBe("security");
  expect(moveSelection(sections, "security", "ArrowUp")).toBe("profile");
  expect(moveSelection(sections, "profile", "ArrowUp")).toBe("profile");
  expect(moveSelection(sections, "delete", "ArrowDown")).toBe("delete");
  expect(moveSelection(sections, "appearance", "Home")).toBe("profile");
  expect(moveSelection(sections, "appearance", "End")).toBe("delete");
  expect(moveSelection(sections, undefined, "ArrowDown")).toBe("profile");
  expect(moveSelection(sections, "appearance", "a")).toBeUndefined();
});
