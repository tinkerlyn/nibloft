import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { t, type InstanceSettings } from "@nibloft/shared";
import { api } from "../lib/api";
import { Button, ErrorText } from "../components/ui";
import { brandingKey } from "../lib/branding";

const key = ["admin", "settings"];

/** Server-wide security choices: what is off by default and administrators may turn on. */
export function SecurityAdmin() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: key, queryFn: async () => (await api<{ settings: InstanceSettings }>("/admin/settings")).settings });
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [origins, setOrigins] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const s = settings.data;
  if (!s) return null;

  async function save(patch: Partial<InstanceSettings>) {
    setError(null);
    setSaved(false);
    setSaving(true);
    try {
      const res = await api<{ settings: InstanceSettings }>("/admin/settings", { method: "PUT", body: patch });
      qc.setQueryData(key, res.settings);
      if (patch.peertubeOrigins) {
        setOrigins(null);
        await qc.invalidateQueries({ queryKey: brandingKey });
      } else {
        await qc.invalidateQueries({ queryKey: ["webhook-policy"] });
      }
      setSaved(true);
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  }

  async function revokeDeviceSessions() {
    if (!window.confirm(t("admin.revokeDeviceSessionsConfirm"))) return;
    setSaving(true);
    setError(null);
    setRevoked(false);
    try {
      await api("/admin/settings/revoke-device-sessions", { method: "POST" });
      await qc.invalidateQueries({ queryKey: ["account-sessions"] });
      setRevoked(true);
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section data-security-admin>
      <h2 className="mb-3 text-lg font-semibold">{t("admin.security")}</h2>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={s.webhookPrivateNetworks}
          disabled={saving}
          onChange={(e) => void save({ webhookPrivateNetworks: e.target.checked })}
        />
        <span>
          <span className="block font-medium">{t("admin.webhookPrivate")}</span>
          <span className="block text-neutral-500">{t("admin.webhookPrivateHelp")}</span>
        </span>
      </label>
      <form
        className="mt-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving && origins !== null) void save({ peertubeOrigins: origins.split(/\s+/).filter(Boolean) });
        }}
      >
        <label className="block text-sm">
          <span className="block font-medium">{t("admin.peertubeOrigins")}</span>
          <span className="block text-neutral-500">{t("admin.peertubeOriginsHelp")}</span>
          <textarea
            className="mt-2 block w-full rounded-md border border-neutral-300 bg-transparent p-2 dark:border-neutral-700"
            rows={3}
            value={origins ?? s.peertubeOrigins.join("\n")}
            disabled={saving}
            onChange={(event) => setOrigins(event.target.value)}
          />
        </label>
        <button
          type="submit"
          className="mt-2 rounded-md border border-neutral-300 px-3 py-1 text-sm disabled:opacity-50 dark:border-neutral-700"
          disabled={saving || origins === null}
        >
          {t("common.save")}
        </button>
      </form>
      {saved && (
        <p className="mt-2 flex items-center gap-1 text-sm text-green-600">
          <Check size={14} /> {t("admin.securitySaved")}
        </p>
      )}
      <div className="mt-4 border-t border-neutral-200 pt-4 text-sm dark:border-neutral-800">
        <p className="mb-2 text-neutral-500">{t("admin.revokeDeviceSessionsHelp")}</p>
        <Button type="button" variant="ghost" disabled={saving} onClick={() => void revokeDeviceSessions()}>
          {t("admin.revokeDeviceSessions")}
        </Button>
        {revoked && (
          <p className="mt-2 text-green-600" role="status">
            {t("admin.deviceSessionsRevoked")}
          </p>
        )}
      </div>
      <ErrorText error={error} />
    </section>
  );
}
