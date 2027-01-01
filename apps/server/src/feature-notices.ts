import {
  FEATURE_NOTICE_CHANNELS,
  FEATURE_NOTICE_DEFAULTS,
  LOCALES,
  tIn,
  type FeatureNoticeChannel,
  type FeatureNoticeSettings,
  type Locale,
  type MessageKey,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import { shownTitle } from "./link-providers.js";
import { noteFeature, type NoticeContent } from "./notices.js";
import { kept, memberWorkspaceIds } from "./permissions.js";
import type { SpaceFeatures } from "./space-features.js";

/**
 * Notices of features for spaces: a feature tells people something about a page, with kinds of its own that each person can switch
 * off. They are lines of `notifications` like all others (notices.ts), so the wait, the questions about rights and the inbox are the
 * same. How to use them is in docs/PLUGINS.md, "What a feature does by itself".
 */

/** A kind of notice that a feature has. */
export interface FeatureNoticeKind {
  /** Stored with each notice, and with what people chose: never rename it. Small letters, digits and `_`. */
  kind: string;
  /** What people read where they switch it off. */
  label: () => string;
}

export interface FeatureNotice {
  /** The page or item it is about. Whoever can't read it is not told. */
  pageId: string;
  userIds: Iterable<string>;
  /**
   * What happened, in one sentence for each language. Everybody who may read the page may read it: no title, name or value of anything
   * else. The notice stands under the page's title, so it needn't be named.
   */
  text: (t: (key: MessageKey, params?: Record<string, string | number>) => string, locale: Locale) => string;
  /** Who did it. They aren't told themselves. */
  actorId?: string | null;
  /** When it happened: whoever came to the page after that isn't told. Now, if not said; in a handler the time of its event. */
  at?: number;
  /** While a notice waits, a later one of its kind about the same page takes its place, unless they name different things here. */
  about?: string;
}

const MAX_TEXT = 300;

/** The same words for everybody. They are written down in each language, so that reading the inbox runs no code of a feature. */
function inEachLanguage(text: FeatureNotice["text"]): Record<Locale, string> {
  return Object.fromEntries(
    LOCALES.map((locale) => {
      const said = shownTitle(text((key, params) => tIn(locale, key, params), locale).slice(0, MAX_TEXT));
      if (!said) throw new Error("A notice has to say something");
      return [locale, said];
    }),
  ) as Record<Locale, string>;
}

const toldOfQuery = `SELECT DISTINCT content ->> '$.feature.key' FROM notifications WHERE user_id = ? AND kind = 'feature' AND delivered_at IS NOT NULL`;

export class FeatureNotices {
  /** By key: the feature's id and the kind. */
  private readonly kinds = new Map<string, { feature: string; label: () => string }>();

  constructor(private readonly features: SpaceFeatures) {
    for (const { id, notices = [] } of features.all)
      for (const { kind, label } of notices) {
        const key = `${id}.${kind}`;
        if (!/^[a-z0-9_]{1,40}$/.test(kind) || this.kinds.has(key)) throw new Error(`There can't be a kind of notice named ${key}`);
        this.kinds.set(key, { feature: id, label });
      }
  }

  /** Tells people, those who may know and want to. In a transaction: in that of a handler's `once`, it is told once. */
  send(tx: DbLike, feature: string, kind: string, { pageId, userIds, text, actorId = null, at = Date.now(), about = "" }: FeatureNotice) {
    const key = `${feature}.${kind}`;
    if (!this.kinds.has(key)) throw new Error(`There is no kind of notice named ${key}`);
    const to = [...new Set(userIds)].filter((userId) => userId !== actorId && this.isWanted(tx, userId, pageId, key));
    if (!to.length) return;
    const content: NoticeContent = { feature: { key, text: inEachLanguage(text) } };
    for (const userId of to) noteFeature(tx, { userId, pageId, actorId, at }, content, `feature ${key} ${pageId} ${about}`);
  }

  /** Whether the feature may tell of this page now, and this person wants it there. Says nothing of their rights on the page. */
  isWanted(db: DbLike, userId: string, pageId: string, key: string, channel: FeatureNoticeChannel = "inbox"): boolean {
    const kind = this.kinds.get(key);
    return !!kind && this.chosen(db, userId, key)[channel] && this.features.spaceWhereOn(db, kind.feature, { pageId, workspaceId: null }) !== null;
  }

  private chosen(db: DbLike, userId: string, key: string) {
    return { ...FEATURE_NOTICE_DEFAULTS, ...storedPrefs(db, userId)[key] };
  }

  /** What this person can choose: kinds of features that are on in a space of theirs, or that they were told of. Somebody else hears of no others. */
  settings(db: DbLike, userId: string, mail: boolean): FeatureNoticeSettings {
    const on = this.kinds.size ? new Set([...this.features.onIn(db, memberWorkspaceIds(db, userId)).values()].flat()) : null;
    const told = this.kinds.size ? new Set(kept<[string], string>(db, toldOfQuery).pluck().all(userId) as string[]) : null;
    const kinds = [...this.kinds].filter(([key, { feature }]) => on!.has(feature) || told!.has(key));
    const stored = kinds.length ? storedPrefs(db, userId) : {};
    const prefsOf = (channel: FeatureNoticeChannel) => Object.fromEntries(kinds.map(([key]) => [key, { ...FEATURE_NOTICE_DEFAULTS, ...stored[key] }[channel]]));
    return {
      kinds: kinds.map(([key, { feature, label }]) => ({ key, label: `${this.features.nameOf(feature)}: ${label()}` })),
      prefs: Object.fromEntries(FEATURE_NOTICE_CHANNELS.map((channel) => [channel, prefsOf(channel)])) as FeatureNoticeSettings["prefs"],
      mail,
    };
  }

  choose(tx: DbLike, userId: string, channel: FeatureNoticeChannel, input: Record<string, boolean>) {
    const prefs = { ...storedPrefs(tx, userId) };
    for (const [key, on] of Object.entries(input)) prefs[key] = { ...prefs[key], [channel]: on };
    tx.update(users).set({ featureNoticePrefs: prefs }).where(eq(users.id, userId)).run();
  }
}

const storedPrefs = (db: DbLike, userId: string) => db.select({ prefs: users.featureNoticePrefs }).from(users).where(eq(users.id, userId)).get()?.prefs ?? {};
