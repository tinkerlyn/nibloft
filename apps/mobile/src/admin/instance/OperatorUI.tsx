import { useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsText } from "../../account/preferences/SettingsUI";
import { ConnectionError } from "../../connection/errors";
import { abortable, assertActive } from "../../connection/http";
import type { MessageKey } from "../../reuse/i18n";
import type { AdminSectionProps } from "../sections";
import type { Notice } from "./controls";
import { Actions } from "./ui";
import { operatorSupported, type OperatorAdmission, type OperatorFamily, type OperatorRequest } from "./operator";

export function supportsOperator(props: AdminSectionProps, family: OperatorFamily) {
  return operatorSupported(props.operator?.admission, family);
}

function waitForOperatorForeground(signal: AbortSignal): Promise<void> {
  assertActive(signal);
  if (AppState.currentState === "active") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      watch.remove();
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      cleanup();
      reject(new ConnectionError("cancelled"));
    };
    const watch = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      cleanup();
      resolve();
    });
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function prepareOperatorDispatch(
  session: Pick<AdminSectionProps["session"], "assertOnline" | "request">,
  discover: () => Promise<OperatorAdmission>,
  signal: AbortSignal,
) {
  await waitForOperatorForeground(signal);
  session.assertOnline();
  const admission = await abortable(discover(), signal);
  // The pinned request proves the same authorization is still an administrator.
  await session.request("/api/admin/settings", { signal });
  return admission;
}

export function operatorError(error: unknown): Notice {
  if (error instanceof ConnectionError) {
    switch (error.code) {
      case "approval_declined":
        return { key: "mobileOperator.declined" };
      case "approval_invalid":
        return { key: "mobileOperator.invalidApproval" };
      case "approval_used":
        return { key: "mobileOperator.used" };
      case "timeout":
        return { key: error.details.delivery === "unsent" ? "mobileOperator.expired" : "mobileSecurity.timedOut" };
      case "offline":
        return { key: "mobileAdmin.offline" };
      case "cancelled":
        return { key: "mobileOperator.cancelled" };
      case "identity_mismatch":
      case "issuer_mismatch":
      case "state_mismatch":
      case "callback_mismatch":
        return { key: "mobileOperator.wrongAccount" };
      case "storage":
        return { key: "mobileOperator.fileFailed" };
    }
    if (error.details.serverCode === "invalid_input") return { error };
    if (error.details.serverCode === "not_found") return { error };
    if (error.code === "throttled") return { key: "mobileInstance.rateLimit" };
  }
  // An operator failure can originate in a relay or plugin that handled a credential.
  return { key: "mobileInstance.failed" };
}

export function useOperatorPanel({ session, operator }: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const active = useRef<AbortController | null>(null);
  const [prompt, setPrompt] = useState<{ summary: string; decide: (confirmed: boolean) => void }>();

  useLayoutEffect(() => {
    const stop = () => active.current?.abort();
    session.signal.addEventListener("abort", stop);
    return () => {
      stop();
      session.signal.removeEventListener("abort", stop);
    };
  }, [session]);

  async function execute(plan: OperatorRequest, owner: AbortSignal) {
    if (!operator || active.current || owner.aborted || session.signal.aborted || AppState.currentState === "background") {
      plan.clear();
      throw new ConnectionError("cancelled");
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    active.current = controller;
    owner.addEventListener("abort", stop, { once: true });
    try {
      return await operator.execute(
        plan,
        (summary, signal) =>
          new Promise<boolean>((resolve) => {
            assertActive(signal);
            const abort = () => decide(false);
            const decide = (confirmed: boolean) => {
              signal.removeEventListener("abort", abort);
              setPrompt(undefined);
              resolve(confirmed);
            };
            signal.addEventListener("abort", abort, { once: true });
            setPrompt({ summary, decide });
            AccessibilityInfo.announceForAccessibility(t("mobileOperator.review"));
          }),
        controller.signal,
      );
    } finally {
      plan.clear();
      owner.removeEventListener("abort", stop);
      active.current = null;
    }
  }

  return {
    execute,
    review: prompt && (
      <SettingsGroup title={t("mobileOperator.review")}>
        <SettingsText>{prompt.summary}</SettingsText>
        <SettingsText kind="detail">{t("mobileOperator.signIn")}</SettingsText>
        <Actions>
          <SettingsButton label={t("common.cancel")} onPress={() => prompt.decide(false)} />
          <SettingsButton label={t("mobileOperator.continue")} onPress={() => prompt.decide(true)} />
        </Actions>
      </SettingsGroup>
    ),
  };
}

export { usePrivateValue } from "./operator-secrets";

export type SecretMode = "kept" | "replaced" | "removed";
type SecretChoice = { mode: SecretMode; value: string };
export const keptSecret: SecretChoice = { mode: "kept", value: "" };

export function secretChange(value: SecretChoice) {
  return value.mode === "kept" ? undefined : value.mode === "removed" ? null : value.value;
}

export function SecretField({
  label,
  value,
  change,
  disabled,
  allowRemove = true,
  configured,
  maxLength,
}: {
  label: string;
  value: SecretChoice;
  change: (choice: SecretChoice) => void;
  disabled: boolean;
  allowRemove?: boolean;
  configured: boolean;
  maxLength: number;
}) {
  const { t } = useAccountPresentation();
  return (
    <>
      <Choices<SecretMode>
        label={label}
        value={value.mode}
        disabled={disabled}
        choices={[
          { value: "kept", label: t(configured ? "mobileOperator.kept" : "mobileOperator.noneKept") },
          { value: "replaced", label: t("mobileOperator.replaced") },
          ...(allowRemove ? [{ value: "removed" as const, label: t("mobileOperator.removed") }] : []),
        ]}
        onChange={(mode) => change({ mode, value: "" })}
      />
      {value.mode === "replaced" && (
        <SettingsInput
          label={label}
          value={value.value}
          onChangeText={(text) => change({ ...value, value: text })}
          secureTextEntry
          autoComplete="off"
          textContentType="none"
          autoCorrect={false}
          autoCapitalize="none"
          editable={!disabled}
          maxLength={maxLength}
        />
      )}
    </>
  );
}

export function ApprovalButton({
  onPress,
  disabled,
  label = "common.save",
  destructive,
  accessibilityLabel,
}: {
  onPress: () => void;
  disabled: boolean;
  label?: MessageKey;
  destructive?: boolean;
  accessibilityLabel?: string;
}) {
  const { t } = useAccountPresentation();
  return (
    <SettingsButton
      label={t(label)}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={t("mobileOperator.signIn")}
      onPress={onPress}
      disabled={disabled}
      destructive={destructive}
    />
  );
}

export function safeOperatorUrl(value: string) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !/[?#]/.test(value);
  } catch {
    return false;
  }
}
