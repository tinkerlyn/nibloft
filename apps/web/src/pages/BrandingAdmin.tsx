import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ImageUp } from "lucide-react";
import {
  APP_NAME_MAX,
  accentColorInput,
  DEFAULT_APP_NAME,
  LOGO_MAX_BYTES,
  SIGN_IN_MESSAGE_MAX,
  signInMessageInput,
  WEEK_STARTS,
  intlLocale,
  t,
  type Branding,
  type InstanceSettings,
  type WeekStart,
} from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import { BrandLogo, useBranding, useSetBranding } from "../lib/branding";
import { useSession } from "../lib/session";
import { pickFiles } from "../editor/upload";
import { BrandMark } from "../components/SidebarBrand";
import { SidebarAccountLabel } from "../components/SidebarFooter";
import { Button, ErrorText } from "../components/ui";
import { SignInBranding } from "../components/SignInBranding";

const settingsKey = ["admin", "settings"];
const input =
  "w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900";

/** The instance's own name, logo and sign-in appearance. */
export function BrandingAdmin() {
  const qc = useQueryClient();
  const branding = useBranding();
  const { user } = useSession();
  const setBranding = useSetBranding();
  const settings = useQuery({ queryKey: settingsKey, queryFn: async () => (await api<{ settings: InstanceSettings }>("/admin/settings")).settings });
  const [name, setName] = useState(settings.data?.appName ?? "");
  const previewName = name.trim() || DEFAULT_APP_NAME;
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const savedName = settings.data?.appName;
  useEffect(() => {
    if (savedName !== undefined) setName(savedName);
  }, [savedName]);

  async function saveName(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    try {
      const res = await api<{ settings: InstanceSettings }>("/admin/settings", { method: "PUT", body: { appName: name } });
      qc.setQueryData(settingsKey, res.settings);
      setBranding((current) => ({ ...current, name: res.settings.appName || DEFAULT_APP_NAME, customName: !!res.settings.appName }));
      setSaved(true);
    } catch (err) {
      setError(err);
    }
  }

  async function saveWeekStart(weekStart: WeekStart) {
    setError(null);
    setSaved(false);
    try {
      const res = await api<{ settings: InstanceSettings }>("/admin/settings", { method: "PUT", body: { weekStart } });
      qc.setQueryData(settingsKey, res.settings);
      setBranding((current) => ({ ...current, weekStart: res.settings.weekStart }));
    } catch (err) {
      setError(err);
    }
  }

  async function upload() {
    const [file] = await pickFiles("image/png,image/jpeg,image/webp,image/gif,image/svg+xml,.svg");
    if (!file) return;
    setError(null);
    setSaved(false);
    if (file.size > LOGO_MAX_BYTES) return setError(new Error(t("error.logoTooLarge")));
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/admin/branding/logo", { method: "POST", body: form, credentials: "same-origin" });
      const data = await res.json();
      if (!res.ok) throw new ApiError(res.status, data.error, data.message);
      setBranding(data.branding as Branding);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function removeLogo() {
    setError(null);
    try {
      setBranding((await api<{ branding: Branding }>("/admin/branding/logo", { method: "DELETE" })).branding);
    } catch (err) {
      setError(err);
    }
  }

  const [signInDraft, setSignInDraft] = useState<{ accentColor: string; signInMessage: string } | null>(null);
  const [savingSignIn, setSavingSignIn] = useState(false);
  const savedAccent = settings.data?.accentColor;
  const savedMessage = settings.data?.signInMessage;
  const signInSupported = savedAccent !== undefined && savedMessage !== undefined;
  const signIn = signInDraft ?? { accentColor: savedAccent ?? "", signInMessage: savedMessage ?? "" };
  const accent = signIn.accentColor.trim();
  const parsedAccent = accentColorInput.safeParse(accent);
  const parsedMessage = signInMessageInput.safeParse(signIn.signInMessage);
  const valid = (!accent || parsedAccent.success) && parsedMessage.success;
  const changed = (parsedAccent.data ?? null) !== savedAccent || (parsedMessage.data || null) !== savedMessage;

  async function saveSignIn(reset = false) {
    if (!signInSupported || savingSignIn || (!reset && (!valid || !changed))) return;
    setError(null);
    setSaved(false);
    setSavingSignIn(true);
    try {
      const { settings: updated } = await api<{ settings: InstanceSettings }>("/admin/settings", {
        method: "PUT",
        body: { accentColor: reset ? null : (parsedAccent.data ?? null), signInMessage: reset ? null : parsedMessage.data || null },
      });
      qc.setQueryData(settingsKey, updated);
      setBranding((current) => ({
        ...current,
        accentColor: updated.accentColor ?? undefined,
        signInMessage: updated.signInMessage ?? undefined,
      }));
      setSignInDraft(null);
      setSaved(true);
    } catch (err) {
      setError(err);
    } finally {
      setSavingSignIn(false);
    }
  }

  return (
    <section data-branding-admin>
      <h2 className="mb-1 text-lg font-semibold">{t("branding.title")}</h2>
      <p className="mb-4 text-sm text-neutral-500">{t("branding.intro")}</p>
      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="space-y-5">
          <form onSubmit={saveName}>
            <label className="block text-sm">
              <span className="mb-1 block font-medium">{t("branding.name")}</span>
              <div className="flex gap-2">
                <input
                  className={input}
                  value={name}
                  maxLength={APP_NAME_MAX}
                  placeholder={DEFAULT_APP_NAME}
                  onChange={(e) => {
                    setName(e.target.value);
                    setSaved(false);
                  }}
                  data-branding-name
                />
                <Button type="submit" disabled={settings.isLoading || name.trim() === (savedName ?? "")}>
                  {t("branding.save")}
                </Button>
              </div>
              <span className="mt-1 block text-neutral-500">{t("branding.nameHelp")}</span>
            </label>
          </form>
          <div className="text-sm">
            <span className="mb-1 block font-medium">{t("branding.logo")}</span>
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex h-14 w-14 items-center justify-center rounded-lg border border-neutral-200 bg-white p-1.5 dark:border-neutral-700 dark:bg-neutral-800">
                <BrandLogo className="h-full w-full" />
              </div>
              <Button variant="ghost" onClick={upload} disabled={busy} data-branding-upload>
                <ImageUp size={16} /> {busy ? t("common.uploading") : t("branding.upload")}
              </Button>
              {branding.logoUrl && (
                <Button variant="danger" onClick={removeLogo}>
                  {t("branding.removeLogo")}
                </Button>
              )}
            </div>
            <span className="mt-1 block text-neutral-500">{t("branding.logoHelp")}</span>
          </div>
          {signInSupported && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void saveSignIn();
              }}
            >
              <fieldset disabled={savingSignIn} className="space-y-2 text-sm">
                <legend className="mb-1 font-medium">{t("branding.signIn")}</legend>
                <label className="block">
                  <span className="mb-1 block">{t("branding.accentColor")}</span>
                  <input
                    className={input}
                    value={signIn.accentColor}
                    maxLength={7}
                    placeholder="#2458A6"
                    spellCheck={false}
                    autoCapitalize="off"
                    aria-describedby="branding-accent-help"
                    aria-invalid={!!accent && !parsedAccent.success}
                    onChange={(event) => {
                      setSignInDraft({ ...signIn, accentColor: event.target.value });
                      setSaved(false);
                    }}
                  />
                </label>
                <p id="branding-accent-help" className="text-neutral-600 dark:text-neutral-400">
                  {t("branding.accentHelp")}
                </p>
                <label className="block">
                  <span className="mb-1 block">{t("branding.signInMessage")}</span>
                  <input
                    className={input}
                    value={signIn.signInMessage}
                    maxLength={SIGN_IN_MESSAGE_MAX}
                    aria-describedby="branding-sign-in-help"
                    aria-invalid={!parsedMessage.success}
                    onChange={(event) => {
                      setSignInDraft({ ...signIn, signInMessage: event.target.value });
                      setSaved(false);
                    }}
                  />
                </label>
                <p id="branding-sign-in-help" className="text-neutral-600 dark:text-neutral-400">
                  {t("branding.signInHelp", { max: SIGN_IN_MESSAGE_MAX })}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" disabled={!valid || !changed}>
                    {t("branding.saveSignIn")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!savedAccent && !savedMessage && !signInDraft}
                    onClick={() => {
                      if (savedAccent || savedMessage) void saveSignIn(true);
                      else setSignInDraft(null);
                    }}
                  >
                    {t("branding.resetSignIn")}
                  </Button>
                </div>
              </fieldset>
            </form>
          )}
          <div className="text-sm">
            <span className="mb-1 block font-medium" id="week-start-label">
              {t("branding.weekStart")}
            </span>
            <div
              className="inline-flex rounded-md border border-neutral-200 p-0.5 dark:border-neutral-700"
              role="radiogroup"
              aria-labelledby="week-start-label"
              data-week-start
            >
              {WEEK_STARTS.map((day) => {
                const on = (settings.data?.weekStart ?? branding.weekStart ?? "monday") === day;
                return (
                  <button
                    key={day}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={settings.isLoading}
                    onClick={() => !on && void saveWeekStart(day)}
                    className={`rounded px-3 py-1 first-letter:uppercase ${on ? "bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-700 dark:text-neutral-100" : "text-neutral-500 hover:bg-neutral-50 dark:hover:bg-neutral-800"}`}
                  >
                    {/* 1 January 2024 was a Monday, 7 January a Sunday. */}
                    {new Date(2024, 0, day === "monday" ? 1 : 7).toLocaleDateString(intlLocale(), { weekday: "long" })}
                  </button>
                );
              })}
            </div>
            <span className="mt-1 block text-neutral-500">{t("branding.weekStartHelp")}</span>
          </div>
          {saved && (
            <p role="status" className="flex items-center gap-1 text-sm text-green-600">
              <Check size={14} /> {t("branding.saved")}
            </p>
          )}
          <ErrorText error={error} />
        </div>
        {/* Always show the draft in the sidebar's header, even if this browser hides it. */}
        <div aria-label={t("branding.preview")}>
          <span className="mb-1 block text-sm font-medium">{t("branding.preview")}</span>
          <div className="overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-800" data-branding-preview>
            <div className="bg-neutral-50 dark:bg-neutral-950">
              <div className="flex min-h-14 items-center px-4">
                <BrandMark name={previewName} />
              </div>
              <div className="flex min-h-11 items-center gap-2 border-t border-neutral-200 px-3 py-1 text-sm font-medium dark:border-neutral-800">
                <SidebarAccountLabel user={user ?? { name: t("account.title"), avatarUrl: null }} />
              </div>
            </div>
            <div className="flex flex-col items-center gap-2 border-t border-neutral-200 px-3 py-5 dark:border-neutral-800" data-branding-sign-in>
              <BrandLogo className="h-10 w-10" />
              <span className="max-w-full text-center text-sm font-semibold wrap-anywhere">{previewName}</span>
              <div className="w-full text-center">
                <SignInBranding accentColor={parsedAccent.data} signInMessage={parsedMessage.data} />
              </div>
              <span className="h-2 w-32 rounded bg-neutral-200 dark:bg-neutral-800" />
              <span className="h-2 w-24 rounded bg-neutral-200 dark:bg-neutral-800" />
              <span className="mt-1 text-[11px] text-neutral-400">{t("branding.poweredBy")}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
