import { useState } from "react";
import { useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { appName, t, type ButtonColor, type FormField } from "@nibloft/shared";
import { api } from "../lib/api";
import { AuthCard, Button } from "../components/ui";
import { ButtonForm, localNow } from "../buttons/ButtonAction";
import { answerOf, isTemporary, isUnavailable, lockOf, PublicLock, type Answer } from "./PublicLock";

interface PublicForm {
  title: string;
  submitLabel: string;
  color: ButtonColor;
  fields: FormField[];
  revision: string;
}

/** A button's form opened from its public link, by someone without an account. */
export function PublicFormPage() {
  const { token = "" } = useParams();
  const qc = useQueryClient();
  const queryKey = ["public-form", token];
  const form = useQuery({
    queryKey,
    queryFn: async (): Promise<Answer<PublicForm>> => {
      const answer = await answerOf(api<PublicForm>(`/forms/${token}`));
      if (!answer.refusal || lockOf(answer.refusal)) return answer;
      // A form already on screen stays there when it is closed or changed, with the answers typed so far. One that now
      // needs a password, or has expired, doesn't: its fields, and what was typed in them, are gone.
      return { ...qc.getQueryData<Answer<PublicForm>>(queryKey), refusal: answer.refusal };
    },
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [sent, setSent] = useState(0);
  const [done, setDone] = useState(false);

  if (form.isLoading) return <AuthCard title={appName()}>{t("common.loading")}</AuthCard>;
  const content = form.data?.content;
  const refusal = form.data?.refusal;
  const lock = lockOf(refusal);
  if (lock)
    return (
      <PublicLock
        key={token}
        lock={lock}
        unlockPath={`/forms/${token}/unlock`}
        unavailable={t("publicForm.notFound")}
        onUnlocked={() => qc.invalidateQueries({ queryKey }, { throwOnError: true })}
      />
    );
  const problem = refusal ?? form.error;
  if (!content) {
    return (
      <AuthCard title={appName()}>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          {isTemporary(problem) ? problem.message : t(refusal?.code === "form_changed" ? "publicForm.changed" : "publicForm.notFound")}
        </p>
      </AuthCard>
    );
  }
  const { revision } = content;
  const shownError = error ?? problem;

  async function submit(answers: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      await api(`/forms/${token}`, { method: "POST", body: { form: answers, now: localNow(), revision } });
      setDone(true);
      setSent((n) => n + 1);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title={content.title}>
      {done ? (
        <div className="space-y-4 text-center" data-form-sent>
          <p className="text-sm">{t("publicForm.thanks")}</p>
          <Button variant="ghost" onClick={() => setDone(false)}>
            {t("publicForm.again")}
          </Button>
        </div>
      ) : (
        <ButtonForm
          key={`${revision}:${sent}`}
          title={content.title}
          fields={content.fields}
          busy={busy}
          error={isUnavailable(shownError) ? t("publicForm.notFound") : shownError}
          onSubmit={submit}
          publicForm
          submitLabel={t("button.submit")}
        />
      )}
    </AuthCard>
  );
}
