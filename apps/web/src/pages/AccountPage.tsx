import { DraftRecoverySettings } from "../team-draft-recovery/DraftRecoverySettings";
import { TeamInvitations } from "../team-invitations/TeamInvitations";
import { invitationText } from "../team-invitations/messages";
import { TeamGroupsSettings } from "../team-groups/TeamGroupsSettings";
import { canCreateInTeam } from "../team-workspaces/client";
import { useTeamWorkspaces } from "../team-workspaces/queries";
import { DeviceSessions } from "../components/DeviceSessions";
import { useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Bot, ExternalLink, Import, SquarePen, Languages, Mail, Monitor, Moon, Palette, Plug, Settings, ShieldCheck, Sparkles, Sun, Trash2, UserRound, Users } from "lucide-react";
import {
  AVATAR_MAX_BYTES,
  EMAIL_KINDS,
  type ConnectedAccount,
  SIDEBAR_ITEMS,
  t,
  type DateOrder,
  type SidebarItem,
  type EmailKind,
  type EmailPrefs,
  type Locale,
  type PublicUser,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from "@nibloft/shared";
import { api } from "../lib/api";
import { copyText } from "../lib/browser";
import { useAccountManagementUrl, useServerHasTeams } from "../lib/client-policy";
import { uploadImage } from "../lib/image-upload";
import { useSession } from "../lib/session";
import { getTheme, setTheme, type ThemeChoice } from "../lib/theme";
import { setSidebarBranding, useSidebarBranding } from "../lib/sidebarBranding";
import { DEFAULT_SHORTCUTS, setSidebarFullWidth, useSidebarFullWidth } from "../lib/sidebarShortcuts";
import { setTabsEnabled, useTabs } from "../lib/tabs";
import { pickFiles } from "../editor/upload";
import { Avatar } from "../components/Avatar";
import { ImageUploadError, useImageUpload } from "../components/ImageUpload";
import { SidebarShortcutsSetting } from "../components/SidebarShortcutsSetting";
import { useShortcutIds } from "../components/SidebarToolbar";
import { Button, ErrorText, Field, LanguageSelect, Rich, Select } from "../components/ui";
import { setLocale } from "../lib/i18n";
import { useModuleOn } from "../lib/modules";
import { notionImport } from "../lib/screens";
import { lazyPart } from "../components/LazyPart";
import { PasskeysPanel } from "../components/Passkeys";
import { SsoLink } from "../components/SsoLink";
import { SsoMailbox } from "../components/SsoMailbox";
import { startTour } from "../lib/onboarding";
import { FileImportSection } from "../components/FileImport";
import { AgentActivityList, ApiTokens, McpConnect } from "../components/ApiTokens";
import { ConnectedServices, useConnectedServices } from "../components/ConnectedServices";
import { clearOfflineData } from "../lib/offline";
import { useRefreshPages, useWorkspaces } from "../lib/queries";
import { Credits } from "../components/Credits";
import { useVersion } from "../components/UpdateNotice";
import { SettingsLayout, useSettingsSection, type SettingsSection } from "../components/SettingsLayout";
import { ReadingSettings } from "../components/ReadingSettings";
import { CaptureSettings } from "../components/CaptureSettings";
import { PluginBoundary } from "../plugins/PluginBoundary";
import { pluginAccountSections, pluginSidebarItems, useAppPluginsVersion, usePlugins } from "../plugins/registry";

/** Ids the sections had when they were all on one page (links to /account#mcp), and where they are now. */
const OLD_IDS: Record<string, string> = { "two-factor": "security", passkeys: "security", email: "emails", mcp: "api" };

export function AccountPage() {
  const { user } = useSession();
  const version = useVersion();
  const services = useConnectedServices();
  const plugins = usePlugins();
  const { discovery, scope: teamScope } = useTeamWorkspaces();
  const managedTeams = discovery.isSuccess ? (discovery.data ?? []).filter(canCreateInTeam) : [];
  // Someone invited is in no team yet. A link to one of these sections opens it before the policy is read, or without it.
  const hasTeams = useServerHasTeams(user?.id ?? "") || !!discovery.data?.length;
  const { section: linked } = useParams();
  const teamSection = (id: string) => hasTeams || linked === id;
  useAppPluginsVersion();
  // A guest has no space to import into, and no tokens nor connected apps.
  const member = user?.role !== "guest";
  const pluginSections = member ? pluginAccountSections() : [];
  const sections: SettingsSection[] = [
    { id: "profile", icon: UserRound, label: () => t("account.profile") },
    { id: "security", icon: ShieldCheck, label: () => t("account.nav.security") },
    { id: "language", icon: Languages, label: () => t("account.language") },
    { id: "appearance", icon: Palette, label: () => t("account.appearance") },
    { id: "reading", icon: BookOpen, label: () => t("reading.title") },
    { id: "emails", icon: Mail, label: () => t("account.emails") },
    ...(member
      ? [
          ...(teamSection("draft-recovery") ? [{ id: "draft-recovery", icon: ShieldCheck, label: () => t("teamDraft.title") }] : []),
          ...(teamSection("team-invitations") ? [{ id: "team-invitations", icon: Mail, label: () => invitationText("title") }] : []),
          ...(managedTeams.length ? [{ id: "team-groups", icon: Users, label: () => t("teamGroups.title") }] : []),
          { id: "capture", icon: SquarePen, label: () => t("capture.capture") },
          ...pluginSections.map(([id, section]) => ({ id: `plugin-${id}`, icon: section.icon, label: () => section.label })),
          { id: "import", icon: Import, label: () => t("account.import") },
          { id: "demo", icon: Sparkles, label: () => t("account.demo") },
          ...(services.data?.length ? [{ id: "services", icon: Plug, label: () => t("services.title") }] : []),
          { id: "api", icon: Bot, label: () => t("account.nav.agents") },
        ]
      : []),
    { id: "delete", icon: Trash2, label: () => t("account.danger") },
  ];
  // Links to connected services and plugin sections wait for them to load.
  const { current, redirect } = useSettingsSection("/account", sections, OLD_IDS, !member || (!services.isPending && !plugins.isPending && !discovery.isPending));
  if (!user) return null;
  if (!current) return redirect;
  const plugin = pluginSections.find(([id]) => `plugin-${id}` === current)?.[1];
  const PluginSection = plugin?.render;
  return (
    <SettingsLayout
      title={t("account.title")}
      action={
        // Also reachable from here, should the sidebar's footer be out of reach.
        user.role === "admin" && (
          <Link
            to="/admin"
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            <Settings size={16} /> {t("admin.title")}
          </Link>
        )
      }
      base="/account"
      sections={sections}
      current={current}
      navLabel={t("account.nav.label")}
      footer={
        <footer className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500">
          {version && <span data-version>{t("admin.version", { version })}</span>}
          <Credits />
        </footer>
      }
    >
      {plugin && PluginSection ? (
        <Section title={plugin.label}>
          <PluginBoundary key={current} resetOn={PluginSection}>
            <PluginSection />
          </PluginBoundary>
        </Section>
      ) : current === "team-groups" ? (
        <TeamGroupsSettings key={teamScope} accountId={user.id} teams={managedTeams} scope={teamScope} />
      ) : (
        <AccountSection id={current} user={user} services={services.data ?? []} />
      )}
    </SettingsLayout>
  );
}

function AccountSection({ id, user, services }: { id: string; user: PublicUser; services: ConnectedAccount[] }) {
  switch (id) {
    case "profile":
      return (
        <>
          <ProfileSection user={user} />
          <EmailSection key={user.email} user={user} />
          <AccountManagementSection userId={user.id} />
        </>
      );
    case "security":
      return (
        <>
          <SsoLink key={user.id} userId={user.id} />
          <PasswordSection />
          <TwoFactorSection />
          <Section title={t("passkeys.title")}>
            <PasskeysPanel />
          </Section>
          <Section title={t("account.sessions.title")}>
            <DeviceSessions />
          </Section>
        </>
      );
    case "language":
      return <LanguageSection user={user} />;
    case "appearance":
      return (
        <>
          <ThemeSection userId={user.id} />
          <SidebarSection user={user} />
        </>
      );
    case "draft-recovery":
      return <DraftRecoverySettings key={user.id} accountId={user.id} />;
    case "team-invitations":
      return user.role === "guest" ? null : <TeamInvitations account={user} />;
    case "capture":
      return (
        <Section title={t("capture.capture")}>
          <CaptureSettings />
        </Section>
      );
    case "reading":
      return (
        <Section title={t("reading.title")}>
          <ReadingSettings />
        </Section>
      );
    case "emails":
      return <EmailPrefsSection />;
    case "import":
      return <ImportSection />;
    case "demo":
      return <DemoSection />;
    case "services":
      return (
        <Section title={t("services.title")}>
          <ConnectedServices accounts={services} />
        </Section>
      );
    case "api":
      return (
        <>
          <Section title={t("mcp.title")}>
            <McpConnect />
          </Section>
          <Section title={t("tokens.title")}>
            <div className="space-y-6">
              <ApiTokens />
              <AgentActivityList />
            </div>
          </Section>
        </>
      );
    case "delete":
      return <DeleteSection />;
    default:
      return null;
  }
}

/** A part of a section's page, under its heading. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-lg font-semibold">{title}</h2>
      {/* Forms keep a readable width on wide screens. */}
      <div className="max-w-2xl">{children}</div>
    </section>
  );
}

function AccountManagementSection({ userId }: { userId: string }) {
  const destination = useAccountManagementUrl(userId);
  if (!destination) return null;
  return (
    <Section title={t("account.management")}>
      <a
        href={destination}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 text-sm font-medium underline underline-offset-2"
      >
        {t("account.managePlan")} <ExternalLink size={14} aria-hidden="true" />
      </a>
    </Section>
  );
}

/** Puts the updated user in the session cache. */
function useSetMe() {
  const qc = useQueryClient();
  return (user: PublicUser) => {
    qc.setQueryData(["me"], user);
    // Names and pictures also appear in the people directory.
    void qc.invalidateQueries({ queryKey: ["users"] });
  };
}

function Saved({ show }: { show: boolean }) {
  return show ? <span className="text-sm text-green-600 dark:text-green-400">{t("common.saved")}</span> : null;
}

function ProfileSection({ user }: { user: PublicUser }) {
  const setMe = useSetMe();
  const [name, setName] = useState(user.name);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const photo = useImageUpload(async (file, retry) => {
    if (file.size > AVATAR_MAX_BYTES) throw new Error(t("error.imageTooLarge"));
    setMe((await uploadImage<{ user: PublicUser }>("/auth/me/avatar", file, retry)).user);
  });

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      setMe((await api<{ user: PublicUser }>("/auth/me", { method: "PATCH", body: { name } })).user);
      setSaved(true);
    } catch (err) {
      setError(err);
    }
  }

  async function upload() {
    const [file] = await pickFiles("image/png,image/jpeg,image/webp,image/gif");
    if (file) await photo.upload(file);
  }

  async function removeAvatar() {
    setMe((await api<{ user: PublicUser }>("/auth/me/avatar", { method: "DELETE" })).user);
  }

  return (
    <Section title={t("account.profile")}>
      <div className="flex items-center gap-4">
        <Avatar name={user.name} url={user.avatarUrl} size={64} />
        <div className="flex gap-2">
          <Button variant="ghost" onClick={upload} disabled={photo.busy}>
            {photo.busy ? t("common.uploading") : user.avatarUrl ? t("account.changePhoto") : t("account.addPhoto")}
          </Button>
          {user.avatarUrl && (
            <Button variant="danger" onClick={removeAvatar}>
              {t("common.remove")}
            </Button>
          )}
        </div>
      </div>
      <ImageUploadError {...photo} />
      <form onSubmit={save} className="mt-4 space-y-3">
        <Field
          label={t("account.displayName")}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setSaved(false);
          }}
          required
          maxLength={100}
        />
        <ErrorText error={error} />
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={!name.trim() || name.trim() === user.name}>
            {t("common.save")}
          </Button>
          <Saved show={saved} />
        </div>
      </form>
    </Section>
  );
}

function EmailSection({ user }: { user: PublicUser }) {
  const setMe = useSetMe();
  const [search] = useSearchParams();
  const mail = useQuery({ queryKey: ["email-prefs"], queryFn: () => api<{ enabled: boolean; prefs: EmailPrefs }>("/account/email") });
  const [email, setEmail] = useState(user.email);
  const [currentPassword, setCurrentPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string>();
  const isCurrent = email.trim().toLowerCase() === user.email;
  const confirmMailbox = user.role !== "guest" && search.get("confirmMailbox") === "1";
  const canConfirm = isCurrent && (!user.emailVerified || confirmMailbox) && mail.data?.enabled;
  const canSubmit = !isCurrent || canConfirm;

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSentTo(undefined);
    setBusy(true);
    try {
      const { user: updated, emailConfirmationPending } = await api<{ user: PublicUser; emailConfirmationPending?: boolean }>("/auth/me", {
        method: "PATCH",
        body: { email, currentPassword },
      });
      setMe(updated);
      setCurrentPassword("");
      if (emailConfirmationPending) {
        setSentTo(email.trim().toLowerCase());
        setEmail(updated.email);
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title={t("auth.email")}>
      <form onSubmit={save} className="space-y-3">
        <Field
          label={t("account.emailAddress")}
          type="email"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setSentTo(undefined);
          }}
          required
          autoComplete="email"
          disabled={busy}
        />
        {!user.emailVerified && <p className="text-sm text-neutral-500">{t("account.emailUnverified")}</p>}
        {confirmMailbox && <p className="text-sm text-neutral-500">{invitationText("mailboxConfirmation")}</p>}
        {canSubmit && (
          <Field
            label={t("account.currentPassword")}
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            required
            autoComplete="current-password"
            disabled={busy}
          />
        )}
        <ErrorText error={error} />
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={!canSubmit || busy}>
            {isCurrent && (!user.emailVerified || confirmMailbox) ? t("account.confirmEmail") : t("account.changeEmail")}
          </Button>
        </div>
        {sentTo && <p role="status" className="text-sm text-neutral-500">{t("account.emailConfirmationSent", { email: sentTo })}</p>}
        {confirmMailbox && (
          <Link className="inline-block text-sm font-medium underline underline-offset-2" to="/account/team-invitations">
            {invitationText("checkInbox")}
          </Link>
        )}
      </form>
      {(user.role !== "guest" || !user.emailVerified) && <SsoMailbox userId={user.id} />}
    </Section>
  );
}

function PasswordSection() {
  const setMe = useSetMe();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (newPassword !== confirm) return setError(new Error(t("account.passwordMismatch")));
    try {
      setMe((await api<{ user: PublicUser }>("/auth/me", { method: "PATCH", body: { currentPassword, newPassword } })).user);
      setCurrentPassword("");
      setNewPassword("");
      setConfirm("");
      setSaved(true);
    } catch (err) {
      setError(err);
    }
  }

  return (
    <Section title={t("auth.password")}>
      <form onSubmit={save} className="space-y-3">
        <Field
          label={t("account.currentPassword")}
          type="password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
          autoComplete="current-password"
        />
        <Field
          label={t("account.newPassword")}
          type="password"
          value={newPassword}
          onChange={(e) => (setNewPassword(e.target.value), setSaved(false))}
          required
          minLength={8}
          autoComplete="new-password"
        />
        <Field
          label={t("account.confirmPassword")}
          type="password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
          minLength={8}
          autoComplete="new-password"
        />
        <p className="text-xs text-neutral-500">{t("account.otherDevices")}</p>
        <ErrorText error={error} />
        <div className="flex items-center gap-3">
          <Button type="submit">{t("account.changePassword")}</Button>
          <Saved show={saved} />
        </div>
      </form>
    </Section>
  );
}

/** Two-factor sign-in with an authenticator app, and the recovery codes for a lost phone. */
function TwoFactorSection() {
  const qc = useQueryClient();
  const setMe = useSetMe();
  const status = useQuery({ queryKey: ["2fa"], queryFn: () => api<TwoFactorStatus>("/auth/2fa") });
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  const refreshStatus = () => qc.invalidateQueries({ queryKey: ["2fa"] });

  const start = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      setSetup(await api<TwoFactorSetup>("/auth/2fa/setup", { method: "POST", body: { password } }));
      setPassword("");
      setCode("");
    });
  };
  const confirmCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await api<{ user: PublicUser; recoveryCodes: string[] }>("/auth/2fa/enable", { method: "POST", body: { code } });
      setMe(res.user);
      setSetup(null);
      setCodes(res.recoveryCodes);
      await refreshStatus();
    });
  };
  const newCodes = () =>
    void run(async () => {
      if (!confirm(t("twoFactor.newRecoveryHelp"))) return;
      const res = await api<{ recoveryCodes: string[] }>("/auth/2fa/recovery-codes", { method: "POST", body: { password } });
      setPassword("");
      setCodes(res.recoveryCodes);
      await refreshStatus();
    });
  const disable = () =>
    void run(async () => {
      const res = await api<{ user: PublicUser }>("/auth/2fa/disable", { method: "POST", body: { password } });
      setPassword("");
      setMe(res.user);
      await refreshStatus();
    });

  if (!status.data) return null;
  const passwordField = (
    <Field
      label={t("account.currentPassword")}
      type="password"
      value={password}
      onChange={(e) => setPassword(e.target.value)}
      required
      autoComplete="current-password"
    />
  );

  let body: ReactNode;
  if (codes) {
    body = (
      <div className="space-y-3" data-recovery-codes>
        <h3 className="font-semibold">{t("twoFactor.recoveryTitle")}</h3>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("twoFactor.recoveryHelp")}</p>
        <ul className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-md border border-neutral-200 bg-neutral-50 p-3 font-mono text-sm sm:max-w-sm dark:border-neutral-800 dark:bg-neutral-900">
          {codes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              void copyText(codes.join("\n")).then(setCopied);
            }}
          >
            {copied ? t("common.copied") : t("common.copy")}
          </Button>
          <Button
            onClick={() => {
              setCodes(null);
              setCopied(false);
            }}
          >
            {t("twoFactor.done")}
          </Button>
        </div>
      </div>
    );
  } else if (setup) {
    body = (
      <form className="space-y-3" onSubmit={confirmCode}>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("twoFactor.scan")}</p>
        {/* White behind the code, so phones read it in dark mode too. */}
        <img
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(setup.qrSvg)}`}
          alt={setup.otpauthUrl}
          width={192}
          height={192}
          className="rounded-md bg-white p-2"
        />
        <p className="text-xs text-neutral-500">
          {t("twoFactor.manualKey")}{" "}
          <code className="break-all rounded bg-neutral-100 px-1 py-0.5 font-mono text-neutral-800 select-all dark:bg-neutral-800 dark:text-neutral-200">
            {setup.secret.replace(/(.{4})/g, "$1 ").trim()}
          </code>
        </p>
        <Field
          label={t("twoFactor.code")}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          required
          autoFocus
          autoComplete="one-time-code"
          inputMode="numeric"
          maxLength={8}
        />
        <ErrorText error={error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || !code.trim()}>
            {t("twoFactor.confirm")}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setSetup(null)}>
            {t("common.cancel")}
          </Button>
        </div>
      </form>
    );
  } else if (!status.data.enabled) {
    body = (
      <form className="space-y-3" onSubmit={start}>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("twoFactor.intro")}</p>
        <p className="text-sm">{t("twoFactor.off")}</p>
        {passwordField}
        <ErrorText error={error} />
        <Button type="submit" disabled={busy || !password}>
          {t("twoFactor.enable")}
        </Button>
      </form>
    );
  } else {
    body = (
      <form className="space-y-3" onSubmit={(e) => e.preventDefault()}>
        <p className="text-sm text-green-700 dark:text-green-400">{t("twoFactor.on")}</p>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("twoFactor.recoveryLeft", { count: status.data.recoveryCodesLeft })}</p>
        {passwordField}
        <ErrorText error={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" disabled={busy || !password} onClick={newCodes}>
            {t("twoFactor.newRecovery")}
          </Button>
          <Button type="button" variant="danger" disabled={busy || !password} onClick={disable} title={t("twoFactor.disableHelp")}>
            {t("twoFactor.disable")}
          </Button>
        </div>
      </form>
    );
  }
  return <Section title={t("twoFactor.title")}>{body}</Section>;
}

const THEMES: { value: ThemeChoice; label: () => string; icon: ReactNode }[] = [
  { value: "light", label: () => t("account.themeLight"), icon: <Sun size={18} /> },
  { value: "dark", label: () => t("account.themeDark"), icon: <Moon size={18} /> },
  { value: "system", label: () => t("account.themeSystem"), icon: <Monitor size={18} /> },
];

function LanguageSection({ user }: { user: PublicUser }) {
  const [error, setError] = useState<unknown>(null);
  async function change(body: { locale: Locale } | { dateOrder: DateOrder | null }) {
    setError(null);
    try {
      await api("/auth/me", { method: "PATCH", body });
      if ("locale" in body) await setLocale(body.locale);
      // Everything on screen (and plugins) is drawn again in the new language, or with the dates in the new order.
      window.location.reload();
    } catch (err) {
      setError(err);
    }
  }
  return (
    <Section title={t("account.language")}>
      <div className="max-w-xs space-y-4">
        <LanguageSelect value={user.locale} onChange={(locale) => void change({ locale })} />
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("account.dateOrder")}</span>
          <Select
            value={user.dateOrder ?? "auto"}
            onChange={(e) => void change({ dateOrder: e.target.value === "auto" ? null : (e.target.value as DateOrder) })}
            className="w-full py-2"
            data-date-order
          >
            <option value="auto">{t("account.dateOrderAuto")}</option>
            <option value="dmy">{t("account.dateOrderDmy")}</option>
            <option value="mdy">{t("account.dateOrderMdy")}</option>
          </Select>
        </label>
      </div>
      <p className="mt-2 text-xs text-neutral-500">{t("account.dateOrderHelp")}</p>
      <ErrorText error={error} />
    </Section>
  );
}

function ThemeSection({ userId }: { userId: string }) {
  const showBrand = useSidebarBranding(userId);
  const [theme, setChoice] = useState(getTheme());
  const tabs = useTabs();
  return (
    <Section title={t("account.appearance")}>
      <div role="radiogroup" aria-label={t("account.theme")} className="grid grid-cols-3 gap-2">
        {THEMES.map((th) => (
          <button
            key={th.value}
            role="radio"
            aria-checked={theme === th.value}
            onClick={() => {
              setTheme(th.value);
              setChoice(th.value);
            }}
            className={`flex flex-col items-center gap-1.5 rounded-lg border px-3 py-3 text-sm ${theme === th.value ? "border-blue-500 ring-2 ring-blue-500/30" : "border-neutral-200 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-800/60"}`}
          >
            {th.icon}
            {th.label()}
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-neutral-500">{t("account.themeHelp")}</p>
      <label className="mt-5 flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 shrink-0 accent-blue-600" checked={showBrand} onChange={(e) => setSidebarBranding(userId, e.target.checked)} />
        {t("account.sidebarBranding")}
      </label>
      {/* The tab bar is only on wide screens. */}
      <label className="mt-5 hidden items-start gap-2 text-sm md:flex">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 accent-blue-600"
          checked={tabs.enabled}
          onChange={(e) => setTabsEnabled(e.target.checked)}
          data-tabs-setting
        />
        <span>
          {t("tabs.setting")}
          <span className="mt-0.5 block text-xs text-neutral-500">{t("tabs.help")}</span>
        </span>
      </label>
    </Section>
  );
}

// The sidebar's items, as named there. A guest has only some of them (no space of their own, tasks…).
type BuiltinSidebarItem = (typeof SIDEBAR_ITEMS)[number];
const SIDEBAR_LABELS: Record<BuiltinSidebarItem, () => string> = {
  search: () => t("search.button"),
  capture: () => t("capture.capture"),
  home: () => t("home.title"),
  reminders: () => t("reminders.title"),
  tasks: () => t("tasks.title"),
  library: () => t("library.title"),
  graph: () => t("graph.title"),
  favorites: () => t("favorites.title"),
  shared: () => t("sidebar.shared"),
  newSpace: () => t("workspace.new"),
  trash: () => t("trash.title"),
};
const GUEST_SIDEBAR: readonly BuiltinSidebarItem[] = ["search", "reminders", "favorites", "shared"];
/** The built-in items that are shortcut buttons (the others are sections of the sidebar below them). */
const SHORTCUTS: ReadonlySet<string> = new Set(DEFAULT_SHORTCUTS);

/**
 * What the sidebar shows: the items to hide (kept with the account, so that every device shows the same), the order
 * of the shortcut buttons and their shape (kept in this browser).
 */
function SidebarSection({ user }: { user: PublicUser }) {
  const setMe = useSetMe();
  const [error, setError] = useState<unknown>(null);
  const defaults = useShortcutIds();
  const wide = useSidebarFullWidth(user.id);
  const builtin = user.role === "guest" ? GUEST_SIDEBAR : SIDEBAR_ITEMS;
  const shortcuts: Record<string, string> = {};
  for (const id of builtin) if (SHORTCUTS.has(id)) shortcuts[id] = SIDEBAR_LABELS[id]();
  for (const [id, item] of pluginSidebarItems()) shortcuts[`plugin:${id}`] = item.label;
  const sections = builtin.filter((id) => !SHORTCUTS.has(id)).map((id) => ({ id, label: SIDEBAR_LABELS[id]() }));
  // Entries of plugins no longer installed are dropped on the next save, so the list can't fill up over time.
  const installed = usePlugins().data;
  const stillThere = (i: SidebarItem) => !installed || !i.startsWith("plugin:") || installed.some((p) => `plugin:${p.id}` === i);
  async function toggle(item: SidebarItem, show: boolean) {
    setError(null);
    const kept = user.sidebarHidden.filter(stillThere);
    const hidden = show ? kept.filter((i) => i !== item) : [...kept, item];
    setMe({ ...user, sidebarHidden: hidden });
    try {
      setMe((await api<{ user: PublicUser }>("/auth/me/sidebar", { method: "PUT", body: { hidden } })).user);
    } catch (err) {
      setMe(user);
      setError(err);
    }
  }
  return (
    <Section title={t("account.sidebar")}>
      <p className="mb-4 text-sm text-neutral-600 dark:text-neutral-400">{t("account.sidebarHelp")}</p>
      <h3 className="mb-1 text-sm font-medium">{t("account.sidebarShortcuts")}</h3>
      <SidebarShortcutsSetting
        userId={user.id}
        defaults={defaults}
        labels={shortcuts}
        hidden={new Set(user.sidebarHidden)}
        onToggle={(id, show) => void toggle(id as SidebarItem, show)}
      />
      <label className="mt-3 flex min-h-11 items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-blue-600"
          checked={wide}
          onChange={(e) => setSidebarFullWidth(user.id, e.target.checked)}
          data-sidebar-full-width
        />
        <span>
          {t("account.sidebarFullWidth")}
          <span className="mt-0.5 block text-xs text-neutral-500">{t("account.sidebarFullWidthHelp")}</span>
        </span>
      </label>
      <h3 className="mt-5 mb-2 text-sm font-medium">{t("account.sidebarSections")}</h3>
      <div className="grid gap-2 sm:grid-cols-2" data-sidebar-sections>
        {sections.map(({ id: item, label }) => (
          <label key={item} className="flex min-h-9 items-center gap-2 text-sm touch:min-h-11">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-blue-600"
              checked={!user.sidebarHidden.includes(item)}
              onChange={(e) => void toggle(item, e.target.checked)}
              data-sidebar-item={item}
            />
            {label}
          </label>
        ))}
      </div>
      <ErrorText error={error} />
    </Section>
  );
}

/** Which e-mails the user gets (once administrators set up e-mail). */
function EmailPrefsSection() {
  const qc = useQueryClient();
  const prefs = useQuery({ queryKey: ["email-prefs"], queryFn: () => api<{ enabled: boolean; prefs: EmailPrefs }>("/account/email") });
  const toggle = async (kind: EmailKind, on: boolean) => {
    const data = await api<{ enabled: boolean; prefs: EmailPrefs }>("/account/email", { method: "PUT", body: { [kind]: on } });
    qc.setQueryData(["email-prefs"], data);
  };
  if (!prefs.data) return null;
  return (
    <Section title={t("account.emails")}>
      {!prefs.data.enabled ? (
        <p className="text-sm text-neutral-500">{t("account.emailsOff")}</p>
      ) : (
        <div className="space-y-2">
          <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{t("account.emailsHelp")}</p>
          {EMAIL_KINDS.map((kind) => (
            <label key={kind} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="h-4 w-4 accent-blue-600"
                checked={prefs.data.prefs[kind]}
                onChange={(e) => void toggle(kind, e.target.checked)}
              />
              {t(`account.email_${kind}`)}
            </label>
          ))}
        </div>
      )}
    </Section>
  );
}

/** The demo page again, for those who deleted it (or never had it). */
function DemoSection() {
  const navigate = useNavigate();
  const refresh = useRefreshPages();
  const [busy, setBusy] = useState(false);
  return (
    <Section title={t("account.demo")}>
      <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{t("account.demoHelp")}</p>
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const { pageId } = await api<{ pageId: string }>("/demo", { method: "POST" });
            await refresh();
            navigate(`/page/${pageId}`);
          } finally {
            setBusy(false);
          }
        }}
      >
        ✨ {t("account.demoCreate")}
      </Button>
      <Button variant="ghost" className="ml-2" onClick={startTour} data-tour-restart>
        {t("tour.restart")}
      </Button>
    </Section>
  );
}

const NotionImport = lazyPart(notionImport, (m) => m.NotionImport);

function ImportSection() {
  const notion = useModuleOn("core_notion_import");
  return (
    <Section title={t("account.import")}>
      <p className="mb-2 text-sm text-neutral-600 dark:text-neutral-400">{t("account.importIntro")}</p>
      <ul className="mb-5 list-disc space-y-1 pl-5 text-sm text-neutral-600 dark:text-neutral-400">
        {(["account.importFiles", "account.importNotion", "account.importCsv", "account.importBackup"] as const).filter((k) => notion || k !== "account.importNotion").map((k) => (
          <li key={k}>
            <Rich text={t(k)} />
          </li>
        ))}
      </ul>
      <div className="space-y-6">
        <FileImportSection />
        {notion && <NotionImport />}
      </div>
    </Section>
  );
}

function DeleteSection() {
  const workspaces = useWorkspaces();
  const owned = (workspaces.data ?? []).filter((w) => w.role === "owner");
  const [chosen, setChosen] = useState("");
  const space = owned.find((w) => w.id === chosen) ?? owned[0];
  const [typed, setTyped] = useState("");
  const [emptyError, setEmptyError] = useState<unknown>(null);
  const [emptied, setEmptied] = useState<number | null>(null);
  const [password, setPassword] = useState("");
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const refreshPages = useRefreshPages();
  const { refresh } = useSession();
  const navigate = useNavigate();
  const name = space ? space.name : "";

  async function empty(e: FormEvent) {
    e.preventDefault();
    if (!space || typed.trim() !== name) return;
    setBusy(true);
    setEmptyError(null);
    try {
      const res = await api<{ deleted: number }>(`/workspaces/${space.id}/content`, { method: "DELETE" });
      setEmptied(res.deleted);
      setTyped("");
      await refreshPages();
    } catch (err) {
      setEmptyError(err);
    } finally {
      setBusy(false);
    }
  }

  async function deleteAccount(e: FormEvent) {
    e.preventDefault();
    if (!password || !confirm(t("account.confirmDeleteAccount"))) return;
    setBusy(true);
    setDeleteError(null);
    try {
      await api("/auth/me", { method: "DELETE", body: { password } });
    } catch (err) {
      setDeleteError(err);
      setBusy(false);
      return;
    }
    await clearOfflineData();
    await refresh();
    navigate("/login", { replace: true });
  }

  return (
    <Section title={t("account.danger")}>
      <div className="space-y-8">
        {owned.length > 0 && (
          <form className="space-y-3" onSubmit={empty}>
            <h3 className="font-semibold">{t("account.emptySpace")}</h3>
            <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("account.emptySpaceHelp")}</p>
            <Select
              value={space?.id ?? ""}
              onChange={(e) => {
                setChosen(e.target.value);
                setTyped("");
                setEmptied(null);
              }}
              aria-label={t("notion.space")}
            >
              {owned.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
            <label className="block text-sm">
              <span className="mb-1 block">
                <Rich text={t("account.emptySpaceConfirm", { name })} />
              </span>
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                className="w-full rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm dark:border-neutral-700"
              />
            </label>
            <div className="flex items-center gap-3">
              <Button type="submit" variant="danger" disabled={busy || typed.trim() !== name}>
                {t("account.emptySpaceButton")}
              </Button>
              {emptied !== null && <span className="text-sm text-green-600 dark:text-green-400">{t("account.emptied", { count: emptied })}</span>}
            </div>
            <ErrorText error={emptyError} />
          </form>
        )}

        <form className="space-y-3" onSubmit={deleteAccount}>
          <h3 className="font-semibold">{t("account.deleteAccount")}</h3>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("account.deleteAccountHelp")}</p>
          <Field
            label={t("account.currentPassword")}
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Button type="submit" variant="danger" disabled={busy || !password}>
            {t("account.deleteAccountButton")}
          </Button>
          <ErrorText error={deleteError} />
        </form>
      </div>
    </Section>
  );
}
