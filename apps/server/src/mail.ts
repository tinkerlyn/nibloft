import { setImmediate } from "node:timers/promises";
import { and, eq, gt, lte, or, sql } from "drizzle-orm";
import nodemailer from "nodemailer";
import {
  ACCOUNT_EMAIL_KINDS,
  appName,
  dateTimeFormat,
  EMAIL_DEFAULTS,
  intlLocale,
  mailSecretFate,
  mailSettingsInput,
  t,
  tIn,
  type DateOrder,
  type EmailKind,
  type EmailPrefs,
  type Locale,
  type MailSettings,
  type MailSettingsInput,
} from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { auditEvents, mailSettings, users } from "./db/schema.js";
import { HttpError } from "./http.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";
import { getInstanceSettings } from "./settings.js";
import { logoUrl } from "./branding.js";

const ROW = "default";
const DEVICE_NOTICE_LIMIT = 3;
const DEVICE_NOTICE_WINDOW_MS = 60 * 60_000;

export type DeviceNotice = { auditId: string; userId: string; deviceName: string } & (
  { kind: "signed_in"; at: number; ip: string } | { kind: "code_reused" | "refresh_reused" }
);

export interface Mail {
  to: string;
  subject: string;
  /** Plain-text body; the HTML version is made from it. */
  text: string;
  /** A button under the text. */
  action?: { label: string; url: string };
  /** Small print under the button (why this e-mail, how to stop it). */
  footer?: string;
}

/** A notification as it is e-mailed: what happened, more of it, and the address in the app that it opens. */
export interface Notification {
  title: string;
  body: string;
  url: string;
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A plain, readable e-mail that looks fine in every client (tables and inline styles only). */
/** `logoUrl`: the instance's own logo (absolute address), shown before its name at the top. */
export function renderMail(mail: Mail, appUrl: string, logoUrl: string | null = null): { html: string; text: string } {
  const paragraphs = mail.text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;line-height:1.55">${escape(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const button = mail.action
    ? `<p style="margin:22px 0"><a href="${escape(mail.action.url)}" style="display:inline-block;background:#2383e2;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600">${escape(mail.action.label)}</a></p>`
    : "";
  const footer = mail.footer ? `<p style="margin:24px 0 0;color:#8a8a8a;font-size:12px;line-height:1.5">${escape(mail.footer)}</p>` : "";
  const html = `<!doctype html><html><body style="margin:0;background:#f6f6f5;padding:24px 12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#262626;font-size:15px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border:1px solid #e5e5e5;border-radius:10px">
<tr><td style="padding:28px 28px 8px"><a href="${escape(appUrl)}" style="color:#262626;text-decoration:none;font-weight:700;font-size:16px">${logoUrl ? `<img src="${escape(logoUrl)}" alt="" height="28" style="height:28px;width:auto;max-width:120px;vertical-align:middle;margin-right:8px;border:0">` : ""}<span style="vertical-align:middle">${escape(appName())}</span></a></td></tr>
<tr><td style="padding:8px 28px 28px">${paragraphs}${button}${footer}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [mail.text, mail.action ? `${mail.action.label}: ${mail.action.url}` : "", mail.footer ?? ""].filter(Boolean).join("\n\n");
  return { html, text };
}

/** Sends e-mail through what administrators set (SMTP or Resend); does nothing until they do. */
/** Replaces the real sending, in tests. */
export type MailSender = (message: { from: string; to: string; subject: string; text: string; html: string }) => Promise<void>;

export function createMailer(opts: {
  db: Db;
  appSecret: string;
  appUrl: string;
  log: { warn: (o: unknown, msg: string) => void; info: (o: unknown, msg: string) => void };
  sender?: MailSender;
}) {
  const { db } = opts;
  const key = secretKey(opts.appSecret, "nibloft-mail");
  const row = () => db.select().from(mailSettings).where(eq(mailSettings.id, ROW)).get();

  /** The custom logo for the top of e-mails: raster images only, since many mail apps don't show SVG. */
  function mailLogo(): string | null {
    const { logo } = getInstanceSettings(db);
    return logo && !logo.endsWith(".svg") ? `${opts.appUrl.replace(/\/$/, "")}${logoUrl(logo)}` : null;
  }

  function get(): MailSettings | null {
    const r = row();
    if (!r) return null;
    const c = mailSettingsInput.parse(r.config);
    return {
      provider: c.provider,
      from: c.from,
      smtp: c.smtp ? { host: c.smtp.host, port: c.smtp.port, security: c.smtp.security, user: c.smtp.user } : null,
      hasSecret: !!r.secret,
    };
  }

  /** Saves the settings; a password or key left out keeps the saved one where `mailSecretFate` allows it. */
  function save(input: MailSettingsInput): MailSettings {
    if (input.provider === "smtp" && !input.smtp) throw new HttpError(400, "invalid_input", t("mail.smtpRequired"));
    const fate = mailSecretFate(get(), input);
    if (fate === "required") throw new HttpError(400, "invalid_input", t(input.provider === "resend" ? "mail.keyRequired" : "mail.passwordAgain"));
    const given = input.provider === "smtp" ? input.smtp?.password : input.resendKey;
    const secret = fate === "given" ? encryptSecret(key, given!) : fate === "kept" ? row()!.secret : null;
    const config = { provider: input.provider, from: input.from, ...(input.provider === "smtp" ? { smtp: { ...input.smtp!, password: undefined } } : {}) };
    const values = { config, secret, updatedAt: new Date() };
    db.insert(mailSettings)
      .values({ id: ROW, ...values })
      .onConflictDoUpdate({ target: mailSettings.id, set: values })
      .run();
    return get()!;
  }

  function remove() {
    db.delete(mailSettings).where(eq(mailSettings.id, ROW)).run();
  }

  const enabled = () => !!row();

  /** Sends one e-mail; throws when the provider refuses it. */
  async function send(mail: Mail): Promise<void> {
    const r = row();
    if (!r) throw new HttpError(400, "mail_off", t("mail.notConfigured"));
    const c = mailSettingsInput.parse(r.config);
    const secret = r.secret ? decryptSecret(key, r.secret) : null;
    const { html, text } = renderMail(mail, opts.appUrl, mailLogo());
    if (opts.sender) return opts.sender({ from: c.from, to: mail.to, subject: mail.subject, text, html });
    if (c.provider === "resend") {
      if (!secret) throw new HttpError(400, "mail_secret", t("mail.secretUnreadable"));
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ from: c.from, to: [mail.to], subject: mail.subject, html, text }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new HttpError(502, "mail_failed", t("mail.failed", { reason: body?.message ?? `HTTP ${res.status}` }));
      }
      return;
    }
    const s = c.smtp!;
    if (s.user && !secret) throw new HttpError(400, "mail_secret", t("mail.secretUnreadable"));
    const transport = nodemailer.createTransport({
      host: s.host,
      port: s.port,
      secure: s.security === "tls",
      requireTLS: s.security === "starttls",
      ignoreTLS: s.security === "none",
      auth: s.user ? { user: s.user, pass: secret! } : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
    try {
      await transport.sendMail({ from: c.from, to: mail.to, subject: mail.subject, text, html });
    } catch (err) {
      throw new HttpError(502, "mail_failed", t("mail.failed", { reason: (err as Error).message }));
    } finally {
      transport.close();
    }
  }

  /** Which kinds of e-mail a user wants. */
  function prefs(userId: string): EmailPrefs {
    const stored = db.select({ p: users.emailPrefs }).from(users).where(eq(users.id, userId)).get()?.p ?? {};
    return Object.fromEntries(ACCOUNT_EMAIL_KINDS.map((k) => [k, stored[k] ?? EMAIL_DEFAULTS[k]])) as EmailPrefs;
  }

  // Notifications are e-mailed in the background; idle() waits for them (tests, shutdown).
  const pending = new Set<Promise<void>>();
  function track(work: Promise<void>) {
    const p = work.finally(() => pending.delete(p));
    pending.add(p);
  }
  function notifyLater(userId: string, kind: EmailKind, n: Notification) {
    track(notify(userId, kind, n));
  }
  const idle = () => Promise.all([...pending]).then(() => undefined);

  function deviceNoticeLater(notice: DeviceNotice) {
    track(
      setImmediate()
        .then(() => notifyDevice(notice))
        .catch((err: unknown) => {
          const cause = err instanceof HttpError ? err.code : err instanceof Error ? err.constructor.name : "Unknown";
          opts.log.warn({ cause }, "Couldn't send an iPad security notice");
        }),
    );
  }

  async function notifyDevice(notice: DeviceNotice) {
    const { auditId, userId, kind } = notice;
    if (!enabled()) return;
    const user = db.select({ email: users.email, locale: users.locale, disabled: users.disabled }).from(users).where(eq(users.id, userId)).get();
    if (!user || user.disabled) return;

    // Anchor the rolling window to this event. Later commits must not take away its allowance.
    const event = db.select({ at: auditEvents.createdAt }).from(auditEvents).where(eq(auditEvents.id, auditId)).get();
    if (!event) return;
    const signedIn = kind === "signed_in";
    const sameAllowance = signedIn
      ? and(eq(auditEvents.action, "account.device_session_created"), eq(auditEvents.actorId, userId))
      : and(
          sql`json_extract(${auditEvents.details}, '$.userId') = ${userId}`,
          or(
            eq(auditEvents.action, "account.device_refresh_reused"),
            and(eq(auditEvents.action, "account.device_session_revoked"), sql`json_extract(${auditEvents.details}, '$.reason') = 'code_reused'`),
          ),
        );
    const recent = db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(and(sameAllowance, gt(auditEvents.createdAt, new Date(event.at.getTime() - DEVICE_NOTICE_WINDOW_MS)), lte(auditEvents.id, auditId)))
      .limit(DEVICE_NOTICE_LIMIT + 1)
      .all();
    if (recent.length > DEVICE_NOTICE_LIMIT) {
      opts.log.info({ userId, kind }, "iPad security notice rate limited");
      return;
    }

    const locale = user.locale as Locale;
    const deviceName = Array.from(notice.deviceName.replace(/[:/.@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "))
      .slice(0, 60)
      .join("");
    const details = signedIn
      ? tIn(locale, "mail.deviceSignedIn", {
          deviceName,
          time: dateTimeFormat({ dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }, intlLocale(locale)).format(notice.at),
        })
      : tIn(locale, kind === "code_reused" ? "mail.deviceCodeReused" : "mail.deviceRefreshReused", { deviceName });
    const ip = signedIn && notice.ip ? tIn(locale, "mail.deviceIp", { ip: notice.ip }) : "";
    await send({
      to: user.email,
      subject: tIn(locale, signedIn ? "mail.deviceSignedInSubject" : "mail.deviceEndedSubject"),
      text: [details, ip, tIn(locale, signedIn ? "mail.deviceSignedInHelp" : "mail.deviceEndedHelp")].filter(Boolean).join("\n\n"),
      action: { label: tIn(locale, "mail.deviceSecuritySettings"), url: new URL("/account/security", opts.appUrl).href },
    });
  }

  /**
   * E-mails a notification to its user, in their language. It is composed just before it goes; null: there is nothing for them.
   * Throws when it can't be sent.
   */
  async function sendNotification(userId: string, compose: (user: { locale: Locale; dateOrder: DateOrder | null }) => Notification | null) {
    if (!enabled()) return;
    const { email, locale, dateOrder, disabled } = users;
    const u = db.select({ email, locale, dateOrder, disabled }).from(users).where(eq(users.id, userId)).get();
    if (!u || u.disabled) return;
    const lang = u.locale as Locale;
    const n = compose({ locale: lang, dateOrder: u.dateOrder });
    if (!n) return;
    await send({
      to: u.email,
      subject: n.title,
      text: n.body ? `${n.title}\n\n${n.body}` : n.title,
      action: { label: tIn(lang, "mail.open"), url: new URL(n.url, opts.appUrl).toString() },
      footer: tIn(lang, "mail.footer", { url: `${opts.appUrl}/account/notifications` }),
    });
  }

  /** E-mails a reminder, a mention or a reply unless the user turned that kind off. Never throws. */
  async function notify(userId: string, kind: EmailKind, n: Notification) {
    try {
      await sendNotification(userId, () => (prefs(userId)[kind] ? n : null));
    } catch (err) {
      opts.log.warn({ err }, "Couldn't send an e-mail");
    }
  }

  return { get, save, remove, enabled, send, prefs, sendNotification, notify, notifyLater, deviceNoticeLater, idle };
}

export type Mailer = ReturnType<typeof createMailer>;
