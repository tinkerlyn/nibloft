import { useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, AppState, Modal, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../account/preferences/SettingsUI";
import { connection, onConnectionPathChanged } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { colors, radius, space, typography } from "../design/tokens";
import { inferenceClient, inputLimit, validInput, type Model, type Quote } from "./client";
import { InferenceFlow, type InferenceState } from "./flow";

type Props = {
  identity: AccountIdentity;
  pageId: string;
  pageTitle: string;
  online: boolean;
  grantsCurrent: () => boolean;
  close: () => void;
};

function Rate({ rate }: { rate: Model["customerRate"] }) {
  const { t } = useAccountPresentation();
  if (!rate) return null;
  const { input, cachedInput, output } = rate.perMillion;
  return <SettingsText>{t("inference.rate", { id: rate.id, input, cached: cachedInput, output })}</SettingsText>;
}

function ModelBounds({ model }: { model: Model }) {
  const { t } = useAccountPresentation();
  return (
    <>
      <SettingsText>{t("inference.modelBounds", { context: model.contextTokens, output: model.outputTokens })}</SettingsText>
      {model.mode === "own-key" && <SettingsText>{t("inference.ownKeyDisclosure")}</SettingsText>}
    </>
  );
}

function QuoteBounds({ quote }: { quote: Quote }) {
  const { t } = useAccountPresentation();
  return (
    <>
      <SettingsText>{t("inference.quoteBounds", { input: quote.inputTokenUpperBound, output: quote.outputTokenLimit })}</SettingsText>
      <Rate rate={quote.customerRate} />
      {quote.maxCredits !== undefined && <SettingsText>{t("inference.maxCredits", { max: quote.maxCredits })}</SettingsText>}
    </>
  );
}

export function PageInferenceSheet({ identity, pageId, pageTitle, online, grantsCurrent, close }: Props) {
  const { t, scheme } = useAccountPresentation();
  const key = accountKey(identity);
  const [state, setState] = useState<InferenceState>({ kind: "loading" });
  const flow = useRef<InferenceFlow | undefined>(undefined);
  const latest = useRef({ online, grantsCurrent, close });

  useLayoutEffect(() => {
    latest.current = { online, grantsCurrent, close };
    if (!online) flow.current?.connectivityLost();
  }, [online, grantsCurrent, close]);

  useLayoutEffect(() => {
    let pathAvailable = true;
    const matches = (candidate: AccountIdentity) => accountKey(candidate) === key;
    const account = () => connection.getSnapshot().accounts.find(({ identity }) => matches(identity));
    const hasSession = () => {
      const current = account();
      return !!current && ["online", "offline", "connecting"].includes(current.state) && !current.recoveryPending && !current.deletionIntent;
    };
    const instance = new InferenceFlow(
      async () => inferenceClient((await connection.pinAccount(identity)).request, pageId),
      {
        online: () => pathAvailable && latest.current.online && account()?.state === "online",
        authorized: () => AppState.currentState === "active" && hasSession() && latest.current.grantsCurrent(),
        bearer: () => connection.bearerRevision(identity),
      },
      setState,
    );
    flow.current = instance;
    const clear = () => {
      instance.dispose();
      setState({ kind: "loading" });
      latest.current.close();
    };
    const app = AppState.addEventListener("change", (status) => {
      if (status !== "active") clear();
    });
    const path = onConnectionPathChanged((available) => {
      pathAvailable = available;
      if (!available) instance.connectivityLost();
    });
    const unsubscribe = connection.subscribe(() => {
      if (!hasSession()) clear();
      else if (account()?.state !== "online") instance.connectivityLost();
    });
    const unbindAuthorization = connection.subscribeAuthorization((changed) => {
      if (matches(changed)) clear();
    });
    const unbindBearer = connection.subscribeBearerRenewal((changed) => {
      if (matches(changed)) instance.bearerChanged();
    });
    if (AppState.currentState !== "active" || !hasSession()) clear();
    else void instance.load();
    return () => {
      instance.dispose();
      flow.current = undefined;
      app.remove();
      path.remove();
      unsubscribe();
      unbindAuthorization();
      unbindBearer();
    };
  }, [identity, key, pageId]);

  const expiresAt = state.kind === "review" ? state.quote.expiresAt : undefined;
  useLayoutEffect(() => {
    if (expiresAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      const remaining = expiresAt - Date.now();
      if (remaining > 0) timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
      else flow.current?.expire();
    };
    expire();
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const dismiss = () => {
    flow.current?.dispose();
    close();
  };
  const message =
    state.kind === "loading"
      ? "common.loading"
      : state.kind === "pending"
        ? (state.busy ?? state.issue)
        : state.kind === "draft"
          ? state.busy
            ? "inference.quoting"
            : state.issue
          : state.kind === "failure"
            ? state.issue
            : undefined;
  useLayoutEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(t(message));
  }, [message, t]);
  const modelLabel = ({ id, mode }: Model) =>
    t("mobileInference.modelChoice", { model: id, mode: t(mode === "hosted" ? "inference.hosted" : "inference.ownKey") });

  return (
    <Modal onRequestClose={dismiss} presentationStyle="formSheet" animationType="none">
      <SafeAreaView style={[styles.root, { backgroundColor: colors.background[scheme] }]}>
        <View style={styles.bar} onAccessibilityEscape={dismiss}>
          <View style={styles.title}>
            <SettingsText kind="header">{t("inference.title")}</SettingsText>
            <SettingsText kind="detail">{pageTitle}</SettingsText>
          </View>
          <SettingsButton label={t("common.close")} onPress={dismiss} />
        </View>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          automaticallyAdjustKeyboardInsets
        >
          {!online && message !== "inference.offline" && <SettingsText>{t("inference.offline")}</SettingsText>}
          {message && <SettingsText>{t(message)}</SettingsText>}
          {state.kind === "failure" && state.retry && (
            <SettingsButton label={t("mobileAuth.tryAgain")} disabled={!online} onPress={() => void flow.current?.load()} />
          )}
          {state.kind === "draft" && (
            <>
              <SettingsText kind="header">{t("inference.chooseModel")}</SettingsText>
              {state.models.length === 0 && <SettingsText>{t("mobileInference.noModels")}</SettingsText>}
              {state.models.map((model) => (
                <View key={model.id} style={styles.model}>
                  <SettingsButton
                    label={modelLabel(model)}
                    checked={state.model === model}
                    disabled={!online || state.busy || model.availability !== "available"}
                    onPress={() => flow.current?.update({ model })}
                  />
                  {model.availability !== "available" && <SettingsText>{t(`inference.key.${model.availability}`)}</SettingsText>}
                </View>
              ))}
              {state.model && (
                <>
                  <ModelBounds model={state.model} />
                  <Rate rate={state.model.customerRate} />
                </>
              )}
              <SettingsText kind="header">{t("inference.input")}</SettingsText>
              <TextInput
                accessibilityLabel={t("inference.input")}
                accessibilityHint={t("mobileInference.manualInput")}
                placeholder={t("mobileInference.manualInput")}
                placeholderTextColor={colors.labelSecondary[scheme]}
                editable={online && !state.busy}
                value={state.input}
                onChangeText={(input) => flow.current?.update({ input })}
                maxLength={inputLimit + 1}
                multiline
                autoCorrect={false}
                autoComplete="off"
                spellCheck={false}
                style={[styles.input, { color: colors.labelPrimary[scheme], borderColor: colors.separator[scheme] }]}
              />
              <SettingsText>{t("inference.inputLimit")}</SettingsText>
              <SettingsText>{t("inference.quoteDisclosure")}</SettingsText>
              <SettingsButton
                label={t("inference.requestQuote")}
                disabled={!online || state.busy || !state.model || !validInput(state.input)}
                onPress={() => void flow.current?.quote()}
              />
            </>
          )}
          {state.kind === "review" && state.draft.model && (
            <>
              <SettingsText kind="header">{modelLabel(state.draft.model)}</SettingsText>
              <ModelBounds model={state.draft.model} />
              <QuoteBounds quote={state.quote} />
              {state.quote.customerRate === undefined && <Rate rate={state.draft.model.customerRate} />}
              <SettingsText kind="header">{t("inference.input")}</SettingsText>
              <Text selectable style={{ color: colors.labelPrimary[scheme] }}>
                {state.draft.input}
              </Text>
              <SettingsText>{t("inference.confirmDisclosure")}</SettingsText>
              <SettingsButton label={t("inference.confirm")} disabled={!online} onPress={() => void flow.current?.confirm()} />
              <SettingsButton label={t("inference.editInput")} onPress={() => flow.current?.edit()} />
            </>
          )}
          {state.kind === "pending" && (
            <SettingsButton label={t("inference.checkStatus")} disabled={!online || !!state.busy} onPress={() => void flow.current?.check()} />
          )}
          {state.kind === "complete" && (
            <>
              {state.receipt.status === "settled" ? (
                <>
                  <SettingsText>
                    {t("inference.usage", {
                      input: state.receipt.usage.inputTokens,
                      cached: state.receipt.usage.cachedInputTokens,
                      output: state.receipt.usage.outputTokens,
                    })}
                  </SettingsText>
                  {state.receipt.answer ? (
                    <>
                      <SettingsText kind="header">{t("inference.answer")}</SettingsText>
                      <Text selectable style={{ color: colors.labelPrimary[scheme] }}>
                        {state.receipt.answer}
                      </Text>
                    </>
                  ) : (
                    <SettingsText>{t("inference.answerUnavailable")}</SettingsText>
                  )}
                </>
              ) : (
                <SettingsText>{t(state.receipt.keyIssue ? `inference.key.${state.receipt.keyIssue}` : "inference.refused")}</SettingsText>
              )}
              <SettingsButton label={t("inference.newRequest")} disabled={!online} onPress={() => void flow.current?.load()} />
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  bar: { alignItems: "center", flexDirection: "row", padding: space[3], gap: space[2] },
  title: { flex: 1 },
  content: { padding: space[4], gap: space[3] },
  model: { gap: space[1] },
  input: {
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 112,
    padding: space[2],
    fontSize: typography.cardBody.size,
    textAlignVertical: "top",
  },
});
