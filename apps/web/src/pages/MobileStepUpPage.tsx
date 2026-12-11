import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { t, type MobileStepUpActionClass } from "@nibloft/shared";
import { AuthCard, Button, ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { LoginPage } from "./LoginPage";

const endpoint = "/mobile/v1/account/step-up/browser";
const sentences = {
  "account-security": "oauth.mobile.stepUpAccountSecurity",
  "account-deletion": "oauth.mobile.stepUpAccountDeletion",
  "administration-users": "oauth.mobile.stepUpAdministrationUsers",
  "administration-settings": "oauth.mobile.stepUpAdministrationSettings",
} as const;

export function MobileStepUpPage() {
  const [params] = useSearchParams();
  const flow = params.get("flow");
  const [signIn, setSignIn] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const complete = params.get("complete") === "1";
  const details = useQuery({
    queryKey: ["mobile-step-up", flow],
    queryFn: () =>
      api<{ actionClass: MobileStepUpActionClass; deviceName: string; effect?: string }>(endpoint, { method: "POST", body: { flow, action: "details" } }),
    enabled: !!flow,
    retry: false,
  });

  async function redirect(action: "approve" | "cancel") {
    const { redirectUrl } = await api<{ redirectUrl: string }>(endpoint, { method: "POST", body: { flow, action } });
    window.location.assign(redirectUrl);
  }

  async function decide(action: "approve" | "cancel") {
    setBusy(true);
    setError(null);
    try {
      if (action === "cancel" || complete) await redirect(action);
      else {
        await api(endpoint, { method: "POST", body: { flow, action: "sign-in" } });
        setSignIn(true);
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const context = details.data && (
    <div className="space-y-2 break-words text-sm">
      <dl>
        <dt>{t("oauth.mobile.device")}</dt>
        <dd>
          <bdi>{details.data.deviceName}</bdi>
        </dd>
      </dl>
      {details.data.effect ? (
        <>
          <p>{t("oauth.mobile.stepUpOperatorRequest")}</p>
          <p dir="auto">{details.data.effect}</p>
        </>
      ) : (
        <p>{t(sentences[details.data.actionClass])}</p>
      )}
    </div>
  );
  const cancel = (
    <Button type="button" variant="ghost" disabled={busy} onClick={() => void decide("cancel")}>
      {t("common.cancel")}
    </Button>
  );

  if (signIn && flow) {
    return (
      <LoginPage
        afterSignIn={() => redirect("approve")}
        ssoReturn={`/oauth/mobile-step-up?flow=${encodeURIComponent(flow)}&complete=1`}
        approvalContext={context}
        approvalCancel={
          <>
            <ErrorText error={error} />
            {cancel}
          </>
        }
      />
    );
  }

  return (
    <AuthCard title={t("oauth.mobile.stepUpTitle")}>
      {context}
      {flow && details.isLoading && <p>{t("common.loading")}</p>}
      <ErrorText error={error ?? details.error} />
      {details.data && (
        <div className="flex gap-2">
          <Button type="button" disabled={busy} onClick={() => void decide("approve")} className="flex-1">
            {t("oauth.mobile.stepUpApprove")}
          </Button>
          {cancel}
        </div>
      )}
    </AuthCard>
  );
}
