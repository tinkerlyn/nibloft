import { useEffect, useRef } from "react";
import { numberFormat, t } from "@nibloft/shared";
import { Button, Modal, Select } from "../components/ui";
import { inputAllowed, type Mode, type Model, type Quote } from "./client";
import type { InferenceController } from "./controller";

type State = ReturnType<InferenceController["getState"]>;
const fieldClass = "mt-1 block w-full min-w-0 rounded-md border border-neutral-300 px-3 py-2 focus-visible:outline-2 dark:border-neutral-700";
const modeLabel = (mode: Mode) => t(mode === "own-key" ? "inference.ownKey" : "inference.hosted");
const value = (n: number) => numberFormat().format(n);

function Rate({ rate }: { rate: NonNullable<Quote["customerRate"]> }) {
  return (
    <p className="wrap-anywhere text-sm">
      {t("inference.rate", {
        id: rate.id,
        input: value(rate.perMillion.input),
        cached: value(rate.perMillion.cachedInput),
        output: value(rate.perMillion.output),
      })}
    </p>
  );
}

function ModelOption({ model }: { model: Model }) {
  return (
    <option value={model.id} disabled={model.availability !== "available"}>
      {model.id}
      {model.availability === "available" ? "" : ` · ${t(`inference.key.${model.availability}`)}`}
    </option>
  );
}

export function InferenceDialog({ state, controller }: { state: State; controller: InferenceController }) {
  const { dialog, open, busy, online, models } = state;
  const step = open ? dialog?.step : undefined;
  const section = useRef<HTMLDivElement>(null);
  useEffect(() => section.current?.focus(), [step]);
  const expiresAt = dialog?.step === "review" ? dialog.quote.expiresAt : undefined;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timeout = window.setTimeout(controller.expireQuote, Math.max(0, Math.min(2_147_483_647, expiresAt - Date.now())));
    return () => window.clearTimeout(timeout);
  }, [controller, expiresAt]);

  if (!open || !dialog) return null;
  const status =
    busy === "quote"
      ? t("inference.quoting")
      : busy === "confirm"
        ? t("inference.confirming")
        : busy === "status"
          ? t("inference.checking")
          : !online
            ? t("inference.offline")
            : undefined;

  return (
    <Modal title={t("inference.title")} onClose={controller.close} trapFocus>
      <div ref={section} tabIndex={-1} className="max-h-[min(70dvh,38rem)] space-y-4 overflow-y-auto p-1 outline-none">
        {dialog.step === "compose" && (
          <>
            <label className="block text-sm">
              {t("inference.mode")}
              <Select
                className="mt-1 block min-h-11 w-full"
                disabled={!!busy}
                value={dialog.mode ?? ""}
                onChange={(e) => controller.edit({ mode: (e.target.value as Mode) || undefined, model: undefined })}
              >
                <option value="">{t("inference.chooseMode")}</option>
                {(["hosted", "own-key"] as const)
                  .filter((mode) => models.some((model) => model.mode === mode))
                  .map((mode) => (
                    <option key={mode} value={mode}>
                      {modeLabel(mode)}
                    </option>
                  ))}
              </Select>
            </label>
            <label className="block text-sm">
              {t("inference.model")}
              <Select
                className="mt-1 block min-h-11 w-full"
                disabled={!dialog.mode || !!busy}
                value={dialog.model?.id ?? ""}
                onChange={(e) => controller.edit({ model: models.find((m) => m.id === e.target.value && m.mode === dialog.mode) })}
              >
                <option value="">{t("inference.chooseModel")}</option>
                {models
                  .filter((model) => model.mode === dialog.mode)
                  .map((model) => (
                    <ModelOption key={model.id} model={model} />
                  ))}
              </Select>
            </label>
            {dialog.mode && !models.some((m) => m.mode === dialog.mode && m.availability === "available") && (
              <ul className="space-y-1 text-sm">
                {models
                  .filter((m) => m.mode === dialog.mode && m.availability !== "available")
                  .map((m) => (
                    <li key={m.id} className="wrap-anywhere">
                      {m.id} · {m.availability !== "available" && t(`inference.key.${m.availability}`)}
                    </li>
                  ))}
              </ul>
            )}
            {dialog.model && (
              <p className="text-sm">{t("inference.modelBounds", { context: value(dialog.model.contextTokens), output: value(dialog.model.outputTokens) })}</p>
            )}
            {dialog.model?.customerRate && <Rate rate={dialog.model.customerRate} />}
            <label className="block text-sm">
              {t("inference.input")}
              <textarea
                className={`${fieldClass} text-base`}
                rows={5}
                value={dialog.input}
                onChange={(e) => controller.edit({ input: e.target.value })}
                readOnly={!!busy}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
              />
            </label>
            {dialog.input.trim() && !inputAllowed(dialog.input) && (
              <p role="alert" className="text-sm">
                {t("inference.inputLimit")}
              </p>
            )}
            <p className="text-sm text-neutral-600 dark:text-neutral-300">{t("inference.quoteDisclosure")}</p>
            {dialog.notice && (
              <p role="alert" className="text-sm">
                {t(`inference.${dialog.notice}`)}
              </p>
            )}
            <Button className="min-h-11" disabled={!online || !!busy || !dialog.model || !inputAllowed(dialog.input)} onClick={() => void controller.quote()}>
              {t("inference.requestQuote")}
            </Button>
          </>
        )}
        {dialog.step === "review" && (
          <>
            <p className="wrap-anywhere text-sm font-medium">
              {dialog.quote.model} · {modeLabel(dialog.composition.mode!)}
            </p>
            <p className="text-sm">
              {t("inference.quoteBounds", { input: value(dialog.quote.inputTokenUpperBound), output: value(dialog.quote.outputTokenLimit) })}
            </p>
            {dialog.quote.customerRate && <Rate rate={dialog.quote.customerRate} />}
            {dialog.quote.maxCredits != null && <p className="text-sm">{t("inference.maxCredits", { max: value(dialog.quote.maxCredits) })}</p>}
            {dialog.composition.mode === "own-key" && <p className="text-sm">{t("inference.ownKeyDisclosure")}</p>}
            <div className="text-sm">
              {t("inference.input")}
              <pre
                className="mt-1 max-h-48 overflow-auto rounded-md border border-neutral-200 p-3 font-sans wrap-anywhere whitespace-pre-wrap dark:border-neutral-700"
                dir="auto"
              >
                {dialog.composition.input}
              </pre>
            </div>
            <p className="text-sm">{t("inference.confirmDisclosure")}</p>
            <div className="flex flex-wrap gap-2">
              <Button className="min-h-11" disabled={!online || !!busy} onClick={() => void controller.confirm()}>
                {t("inference.confirm")}
              </Button>
              <Button className="min-h-11" variant="ghost" onClick={controller.revise}>
                {t("inference.editInput")}
              </Button>
            </div>
          </>
        )}
        {dialog.step === "pending" && (
          <>
            <p className="text-sm" role="status">
              {t(dialog.quoted ? "inference.quoted" : dialog.checkFailed ? "inference.statusFailed" : "inference.pending")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button className="min-h-11" disabled={!online || !!busy} onClick={() => void controller.checkStatus()}>
                {t("inference.checkStatus")}
              </Button>
              {dialog.quoted && models.length > 0 && (
                <Button variant="ghost" className="min-h-11" onClick={controller.startNew}>
                  {t("inference.newRequest")}
                </Button>
              )}
            </div>
          </>
        )}
        {dialog.step === "blocked" && (
          <p role="alert" className="text-sm">
            {t(`inference.${dialog.notice}`)}
          </p>
        )}
        {dialog.step === "done" &&
          (dialog.receipt.status === "canceled" ? (
            <p role="status" className="text-sm">
              {t(dialog.receipt.keyIssue ? `inference.key.${dialog.receipt.keyIssue}` : "inference.refused")}
            </p>
          ) : (
            <>
              <p role="status" className="text-sm">
                {t("inference.usage", {
                  input: value(dialog.receipt.usage.inputTokens),
                  cached: value(dialog.receipt.usage.cachedInputTokens),
                  output: value(dialog.receipt.usage.outputTokens),
                })}
              </p>
              {dialog.receipt.answer ? (
                <div className="text-sm">
                  {t("inference.answer")}
                  <pre
                    className="mt-1 max-h-72 overflow-auto rounded-md border border-neutral-200 p-3 font-sans wrap-anywhere whitespace-pre-wrap dark:border-neutral-700"
                    dir="auto"
                  >
                    {dialog.receipt.answer}
                  </pre>
                </div>
              ) : (
                <p className="text-sm">{t("inference.answerUnavailable")}</p>
              )}
            </>
          ))}
        {status && (
          <p role="status" className="text-sm">
            {status}
          </p>
        )}
        <div className="flex justify-end">
          <Button className="min-h-11" variant="ghost" onClick={controller.close}>
            {t("common.close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
