import { LOCALES, setLocaleResolver } from "@nibloft/shared";
import { afterEach, expect, it } from "vitest";
import { teamWorkspaceText } from "../src/team-workspaces/messages";

afterEach(() => setLocaleResolver(() => "en"));

it("shows localized creation, recovery and grant controls in all five languages", () => {
  const keys = ["destination", "unknown", "refresh", "back", "ownerHelp", "pageLookupUnavailable"] as const;
  const messages = LOCALES.map((locale) => {
    setLocaleResolver(() => locale);
    return keys.map((key) => teamWorkspaceText(key));
  });
  for (const [index] of keys.entries()) {
    expect(messages.every((catalogue) => catalogue[index]?.trim())).toBe(true);
    expect(new Set(messages.map((catalogue) => catalogue[index])).size).toBe(LOCALES.length);
  }
});
