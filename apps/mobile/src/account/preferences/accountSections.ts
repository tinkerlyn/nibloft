import type { MessageKey } from "../../reuse/i18n";

/**
 * The sections of My account, in the order of the web's account page (apps/web/src/pages/AccountPage.tsx), with the
 * iPad-only sections placed where they belong: Notifications after Quick capture, Offline downloads before Import. Each
 * section is one pane (`sections/*.tsx`); `AccountScreen` lists them in a vertical navigation beside the pane.
 */
export const accountSectionIds = [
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
] as const;
export type AccountSectionId = (typeof accountSectionIds)[number];

export type AccountSection = { id: AccountSectionId; label: MessageKey; symbol: string };

const catalogue: Record<AccountSectionId, Omit<AccountSection, "id">> = {
  profile: { label: "account.profile", symbol: "person.crop.circle" },
  security: { label: "account.nav.security", symbol: "lock.shield" },
  language: { label: "account.language", symbol: "globe" },
  appearance: { label: "account.appearance", symbol: "paintpalette" },
  reading: { label: "reading.title", symbol: "book" },
  emails: { label: "account.emails", symbol: "envelope" },
  capture: { label: "capture.capture", symbol: "square.and.pencil" },
  notifications: { label: "mobilePush.title", symbol: "bell.badge" },
  offline: { label: "mobileDownloads.title", symbol: "arrow.down.circle" },
  import: { label: "account.import", symbol: "square.and.arrow.down" },
  agents: { label: "account.nav.agents", symbol: "sparkles" },
  about: { label: "credits.about", symbol: "info.circle" },
  delete: { label: "account.danger", symbol: "trash" },
};

/** What decides which sections exist. */
export type SectionAccess = {
  signedIn: boolean;
  /** A guest has no space of their own: no import, tokens or agents (as on the web). */
  guest: boolean;
  /** The connected server can import files. */
  canImport: boolean;
  /** The connected server has the security and connections operations the iPad uses for tokens and agents. */
  canManageAgents: boolean;
};

export function visibleSections({ signedIn, guest, canImport, canManageAgents }: SectionAccess): AccountSection[] {
  const shown = (id: AccountSectionId) => {
    if (!signedIn) return id === "about";
    // Quick capture needs a space of one's own, like the web (members only).
    if (id === "capture") return !guest;
    if (id === "import") return canImport && !guest;
    if (id === "agents") return canManageAgents && !guest;
    return true;
  };
  return accountSectionIds.filter(shown).map((id) => ({ id, ...catalogue[id] }));
}

export function parseSection(value: unknown): AccountSectionId | undefined {
  return accountSectionIds.find((id) => id === value);
}

/** The section to show: the wanted one if it exists, otherwise the first (the web redirects to its first section too). */
export function resolveSection(sections: readonly AccountSection[], wanted: AccountSectionId | undefined): AccountSectionId | undefined {
  return sections.find(({ id }) => id === wanted)?.id ?? sections[0]?.id;
}

/** Arrow keys, Home and End move the selection through the list, without wrapping. */
export function moveSelection(sections: readonly AccountSection[], current: AccountSectionId | undefined, key: string): AccountSectionId | undefined {
  const index = sections.findIndex(({ id }) => id === current);
  const last = sections.length - 1;
  const target =
    key === "ArrowDown" ? (index < 0 ? 0 : Math.min(index + 1, last)) : key === "ArrowUp" ? Math.max(index - 1, 0) : key === "Home" ? 0 : key === "End" ? last : undefined;
  return target === undefined ? undefined : sections[target]?.id;
}

/**
 * The section the detail shows. A wide window always shows one (the first until the person chooses another). A compact
 * window shows the list until they choose, and the list again if the chosen section went away.
 */
export function shownSection(sections: readonly AccountSection[], selected: AccountSectionId | undefined, compact: boolean): AccountSectionId | undefined {
  const current = resolveSection(sections, selected);
  return compact ? (selected && current === selected ? selected : undefined) : current;
}
