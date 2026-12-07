import { useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import { AuthCard, Button, ErrorText } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useSession } from "../lib/session";

export function ConfirmEmailPage() {
  const token = useLocation().hash.slice(1);
  const qc = useQueryClient();
  const { user, loading } = useSession();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const needsSignIn = !user || (error instanceof ApiError && error.status === 401);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/auth/confirm-email", { method: "POST", body: { token } });
      setDone(true);
      await Promise.all([qc.invalidateQueries({ queryKey: ["me"] }), qc.invalidateQueries({ queryKey: ["users"] })]);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title={t("account.confirmEmail")} subtitle={done ? t("account.emailConfirmed") : undefined}>
      {!done && token && (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-neutral-500">{t("account.emailConfirmSignIn")}</p>
          {needsSignIn && !loading && (
            <Link to="/login" target="_blank" rel="noopener noreferrer" className="block text-sm text-blue-600 hover:underline dark:text-blue-400">
              {t("login.submit")}
            </Link>
          )}
          <ErrorText error={error} />
          <Button type="submit" className="w-full" disabled={busy || loading}>
            {t("account.confirmEmail")}
          </Button>
        </form>
      )}
      {!token && <p className="text-sm text-neutral-500">{t("account.emailLinkInvalid")}</p>}
      <p className="mt-4 text-center text-sm">
        <Link to="/account" className="text-neutral-500 hover:underline">
          {t("account.title")}
        </Link>
      </p>
    </AuthCard>
  );
}
