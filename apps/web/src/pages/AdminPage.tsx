import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DatabaseBackup,
  ImageIcon,
  KeyRound,
  Mail,
  Palette,
  FileStack,
  Server,
  Puzzle,
  ScrollText,
  ShieldCheck,
  UserPlus,
  UserRound,
  Users,
  UsersRound,
} from "lucide-react";
import { t, type PublicUser, type MemberRole } from "@nibloft/shared";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { Button, ErrorText, Rich } from "../components/ui";
import { AdminUserDeletion } from "../components/AdminUserDeletion";
import { AdminUserEmail } from "../components/AdminUserEmail";
import { PluginsAdmin } from "./PluginsAdmin";
import { BackupsAdmin } from "./BackupsAdmin";
import { MailAdmin } from "./MailAdmin";
import { SsoAdmin } from "./SsoAdmin";
import { SecurityAdmin } from "./SecurityAdmin";
import { BrandingAdmin } from "./BrandingAdmin";
import { CoverSearchAdmin } from "./CoverSearchAdmin";
import { PageTypesAdmin } from "./PageTypesAdmin";
import { GuestsAdmin } from "./GuestsAdmin";
import { GroupsAdmin } from "./GroupsAdmin";
import { AuditLogAdmin } from "./AuditLogAdmin";
import { EventDeliveriesAdmin } from "./EventDeliveriesAdmin";
import { InviteAdmin } from "./InviteAdmin";
import { MachineKeysAdmin } from "./MachineKeysAdmin";
import { SetupAssistantCard } from "./SetupAssistant";
import { UpdateBanner, VersionLine } from "../components/UpdateNotice";
import { SettingsLayout, useSettingsSection, type SettingsSection } from "../components/SettingsLayout";

/** The sections, in order, each on its own page (/admin/<id>), opened from the menu on the left. */
const SECTIONS: SettingsSection[] = [
  { id: "users", icon: Users, label: () => t("admin.nav.users") },
  { id: "groups", icon: UsersRound, label: () => t("admin.nav.groups") },
  { id: "guests", icon: UserRound, label: () => t("admin.nav.guests") },
  { id: "page-types", icon: FileStack, label: () => t("pageType.adminTitle") },
  { id: "invite", icon: UserPlus, label: () => t("admin.nav.invite") },
  { id: "backups", icon: DatabaseBackup, label: () => t("admin.nav.backups") },
  { id: "mail", icon: Mail, label: () => t("admin.nav.mail") },
  { id: "sso", icon: KeyRound, label: () => t("admin.nav.sso") },
  { id: "branding", icon: Palette, label: () => t("admin.nav.branding") },
  { id: "covers", icon: ImageIcon, label: () => t("admin.nav.covers") },
  { id: "security", icon: ShieldCheck, label: () => t("admin.nav.security") },
  { id: "machine-keys", icon: Server, label: () => t("admin.nav.machineKeys") },
  { id: "activity", icon: ScrollText, label: () => t("admin.nav.activity") },
  { id: "plugins", icon: Puzzle, label: () => t("admin.nav.plugins") },
];

export function AdminPage() {
  const { current, redirect } = useSettingsSection("/admin", SECTIONS);
  if (!current) return redirect;
  return (
    <SettingsLayout
      title={t("admin.title")}
      top={
        <>
          <UpdateBanner />
          <SetupAssistantCard />
        </>
      }
      base="/admin"
      sections={SECTIONS}
      current={current}
      navLabel={t("admin.nav.label")}
      footer={<VersionLine />}
    >
      <AdminSection id={current} />
    </SettingsLayout>
  );
}

function AdminSection({ id }: { id: string }) {
  switch (id) {
    case "users":
      return <UsersAdmin />;
    case "groups":
      return <GroupsAdmin />;
    case "guests":
      return <GuestsAdmin />;
    case "page-types":
      return <PageTypesAdmin />;
    case "invite":
      return <InviteAdmin />;
    case "backups":
      return (
        <>
          <BackupDownload />
          <BackupsAdmin />
        </>
      );
    case "mail":
      return <MailAdmin />;
    case "sso":
      return <SsoAdmin />;
    case "branding":
      return <BrandingAdmin />;
    case "covers":
      return <CoverSearchAdmin />;
    case "security":
      return <SecurityAdmin />;
    case "machine-keys":
      return <MachineKeysAdmin />;
    case "activity":
      return (
        <>
          <EventDeliveriesAdmin />
          <AuditLogAdmin />
        </>
      );
    case "plugins":
      return <PluginsAdmin />;
    default:
      return null;
  }
}

/** The members, their role, and turning their account or two-factor sign-in off. */
function UsersAdmin() {
  const { user: me } = useSession();
  const qc = useQueryClient();
  const users = useQuery({
    queryKey: ["admin", "users"],
    queryFn: () => api<{ users: PublicUser[] }>("/admin/users"),
  });
  const updateUser = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: { role?: MemberRole; disabled?: boolean } }) =>
      api(`/admin/users/${id}`, { method: "PATCH", body: patch }),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ["admin", "users"] }), qc.invalidateQueries({ queryKey: ["users"] })]),
  });
  const resetTwoFactor = useMutation({
    mutationFn: (id: string) => api(`/admin/users/${id}/2fa`, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["admin", "users"] }),
  });
  return (
    <section>
      <h2 className="mb-3 text-lg font-semibold">{t("admin.users")}</h2>
      <ErrorText error={updateUser.error} />
      {/* Wider than a phone: it scrolls sideways to the buttons. */}
      <div className="overflow-x-auto rounded-lg border border-neutral-200 dark:border-neutral-800">
        <table className="w-full text-sm">
          <thead className="bg-neutral-50 text-left text-neutral-500 dark:bg-neutral-950">
            <tr>
              <th className="px-3 py-2 font-medium">{t("auth.name")}</th>
              <th className="px-3 py-2 font-medium">{t("auth.email")}</th>
              <th className="px-3 py-2 font-medium">{t("admin.role")}</th>
              <th className="px-3 py-2 font-medium">{t("admin.status")}</th>
            </tr>
          </thead>
          <tbody>
            {/* Guests have their own page. */}
            {users.data?.users
              .filter((u) => u.role !== "guest")
              .map((u) => (
                <tr key={u.id} className="border-t border-neutral-200 dark:border-neutral-800">
                  <td className="px-3 py-2">
                    {u.name}
                    {u.twoFactor && (
                      <span
                        className="ml-2 rounded bg-green-100 px-1.5 py-0.5 text-xs text-green-800 dark:bg-green-900/40 dark:text-green-300"
                        title={t("twoFactor.title")}
                      >
                        {t("twoFactor.badge")}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-neutral-500">
                    {u.email}
                    {u.id !== me?.id && <AdminUserEmail user={u} />}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      className="rounded border border-neutral-300 bg-transparent px-2 py-1 dark:border-neutral-700"
                      value={u.role}
                      onChange={(e) =>
                        updateUser.mutate({
                          id: u.id,
                          patch: { role: e.target.value as MemberRole },
                        })
                      }
                    >
                      <option value="member">{t("admin.member")}</option>
                      <option value="admin">{t("admin.admin")}</option>
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    {u.id === me?.id ? (
                      <span className="text-neutral-400">{t("common.you")}</span>
                    ) : (
                      <Button
                        variant={u.disabled ? "ghost" : "danger"}
                        onClick={() =>
                          updateUser.mutate({
                            id: u.id,
                            patch: { disabled: !u.disabled },
                          })
                        }
                      >
                        {u.disabled ? t("admin.enable") : t("admin.disable")}
                      </Button>
                    )}
                    {u.twoFactor && u.id !== me?.id && (
                      <Button
                        variant="ghost"
                        className="ml-2"
                        onClick={() => {
                          if (
                            confirm(
                              t("twoFactor.adminResetConfirm", {
                                name: u.name,
                              }),
                            )
                          )
                            resetTwoFactor.mutate(u.id);
                        }}
                      >
                        {t("twoFactor.adminReset")}
                      </Button>
                    )}
                    {u.id !== me?.id && <AdminUserDeletion user={u} />}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** A backup downloaded now (the scheduled ones are in BackupsAdmin). */
function BackupDownload() {
  // Attached files kept in a bucket (FILES_S3_BUCKET), which backups leave out.
  const filesBucket = useQuery({
    queryKey: ["admin", "backups", "files"],
    queryFn: async () => (await api<{ filesBucket: string | null }>("/admin/backups/schedule")).filesBucket,
  });
  return (
    <section>
      <h2 className="mb-1 text-lg font-semibold">{t("admin.backup")}</h2>
      <p className="mb-3 text-sm text-neutral-500">
        <Rich text={t("admin.backupHelp")} />
      </p>
      {filesBucket.data && (
        <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <Rich text={t("admin.backupFilesInBucket", { bucket: filesBucket.data })} />
        </p>
      )}
      <a
        href="/api/admin/backup"
        download
        className="inline-flex items-center gap-2 rounded-md bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
      >
        {t("admin.downloadBackup")}
      </a>
    </section>
  );
}
