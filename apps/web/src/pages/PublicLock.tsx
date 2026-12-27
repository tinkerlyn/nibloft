import { useState } from "react";
import { t } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import { AuthCard, Button, ErrorText, Field } from "../components/ui";

/** Why a public link or form can't be shown yet, from the error its first request got; null for any other error. */
export function lockOf(error: unknown): "password_required" | "link_expired" | null {
  return error instanceof ApiError && (error.code === "password_required" || error.code === "link_expired") ? error.code : null;
}

/**
 * The one answer for a public link or form that is missing, was removed or is turned off: which of these it is stays
 * unsaid. Older servers gave the policy's own code with the same 404. Any other error is not about the link's existence.
 */
export function isUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && ["not_found", "public_links_off", "public_forms_off"].includes(error.code);
}

/**
 * The server couldn't answer for now (offline, too many requests, a failure, formulas with too much text), so nothing is
 * known about the link.
 */
export function isTemporary(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 0 || error.status === 429 || error.status >= 500 || error.code === "formulas_too_long");
}

/** What the server last said for certain about a public link, page or form: its content, or why there is none. */
export interface Answer<T> {
  content?: T;
  refusal?: ApiError;
}

/**
 * The answer to keep as a query's data. A refusal takes the place of the content there, so a passing failure, which only
 * sets the query's error, can't bring back what was refused: only the next successful answer does.
 */
export async function answerOf<T>(request: Promise<T>): Promise<Answer<T>> {
  try {
    return { content: await request };
  } catch (error) {
    if (isTemporary(error) || !(error instanceof ApiError)) throw error;
    return { refusal: error };
  }
}

/**
 * What a visitor sees before a protected link opens: a small password page, or "This link has expired". `unlockPath`
 * is the API address that takes the password (`/public/<token>/unlock` or `/forms/<token>/unlock`), `unavailable` what
 * to say when the link or form was taken down in the meantime. `onUnlocked` asks for the content again: when that fails,
 * the password can be sent again.
 */
export function PublicLock({
  lock,
  unlockPath,
  unavailable,
  onUnlocked,
}: {
  lock: "password_required" | "link_expired";
  unlockPath: string;
  unavailable: string;
  onUnlocked: () => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (lock === "link_expired") {
    return (
      <AuthCard title={t("public.expired")}>
        <p className="text-center text-sm text-neutral-600 dark:text-neutral-400" data-link-expired>
          {t("public.expiredHelp")}
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={t("public.passwordTitle")} subtitle={t("public.passwordHelp")}>
      <form
        className="space-y-4"
        data-link-password
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api(unlockPath, { method: "POST", body: { password } });
            await onUnlocked();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field
          label={t("public.passwordLabel")}
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <ErrorText error={isUnavailable(error) ? unavailable : error} />
        <Button type="submit" className="w-full" disabled={busy || !password}>
          {t("public.unlock")}
        </Button>
      </form>
    </AuthCard>
  );
}
