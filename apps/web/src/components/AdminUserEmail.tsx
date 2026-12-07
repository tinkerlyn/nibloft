import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { t, type PublicUser } from "@nibloft/shared";
import { api } from "../lib/api";
import { Button, CancelButton, ErrorText, Field, Modal } from "./ui";

export function AdminUserEmail({ user }: { user: PublicUser }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState(user.email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const close = () => setEditing(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/users/${user.id}`, { method: "PATCH", body: { email } });
      await Promise.all([qc.invalidateQueries({ queryKey: ["admin"] }), qc.invalidateQueries({ queryKey: ["users"] })]);
      close();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        variant="ghost"
        onClick={() => {
          setEmail(user.email);
          setError(null);
          setEditing(true);
        }}
      >
        {t("account.changeEmail")}
      </Button>
      {editing && (
        <Modal title={t("account.changeEmail")} onClose={close}>
          <form onSubmit={submit} className="space-y-3">
            <p className="text-sm text-neutral-500">{t("admin.emailAssignment", { name: user.name })}</p>
            <Field label={t("account.emailAddress")} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required disabled={busy} />
            <ErrorText error={error} />
            <div className="flex justify-end gap-2">
              <CancelButton onClose={close} />
              <Button type="submit" disabled={busy}>
                {t("common.save")}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
