import { useState } from "react";
import { t } from "@nibloft/shared";
import { keyProblemText, type KeyImportPreview } from "@nibloft/shared/row-keys";
import { Button, CancelButton, Modal, useModalClose } from "../components/ui";

/** So many of the keys that can't be kept are listed; the count tells of all. */
const LISTED = 100;

interface Props {
  preview: KeyImportPreview;
  onImport: (keepKeys: boolean) => Promise<void>;
  onClose: () => void;
}

/** A CSV file with keys for an ID column (WEB-7): whether its rows keep them, and which can't be had, before anything is written. */
export default function KeyImport(props: Props) {
  return (
    <Modal title={t("import.keys")} onClose={props.onClose}>
      <Choice {...props} />
    </Modal>
  );
}

function Choice({ preview: { columns, kept, without, problems }, onImport, onClose }: Props) {
  const close = useModalClose(onClose);
  // With keys that can't be had nobody gives up the others without choosing to.
  const [keep, setKeep] = useState<boolean | null>(problems.length ? null : true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      await onImport(keep!);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const option = (value: boolean, name: string, help: string[]) => {
    const disabled = value && problems.length > 0;
    return (
      <label className={`flex items-start gap-2 ${disabled ? "opacity-50" : ""}`}>
        <input
          type="radio"
          name="keys"
          className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
          checked={keep === value}
          disabled={disabled || busy}
          onChange={() => setKeep(value)}
        />
        <span className="min-w-0">
          {name}
          <span className="block text-xs text-neutral-500">{help.join(" ")}</span>
        </span>
      </label>
    );
  };
  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <p className="break-words">{t("import.keysFound", { count: kept, names: columns.join(", ") })}</p>
      {problems.length > 0 && (
        <div role="alert" className="space-y-1">
          <p>{t("import.keysRefused", { count: problems.length })}</p>
          <ul className="max-h-[35dvh] divide-y divide-neutral-200 overflow-y-auto border-y border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {problems.slice(0, LISTED).map((problem, i) => (
              <li key={i} className="py-1.5 break-words">
                <span className="text-neutral-500 tabular-nums">{t("import.line", { line: problem.line! })}</span> · {keyProblemText(problem)}
              </li>
            ))}
          </ul>
          {problems.length > LISTED && <p className="text-xs text-neutral-500">{t("property.oneEntryMore", { count: problems.length - LISTED })}</p>}
          <p>{t("import.keysFix")}</p>
        </div>
      )}
      <fieldset className="space-y-2">
        <legend className="sr-only">{t("import.keys")}</legend>
        {option(true, t("import.keysKeep"), [...(without ? [t("import.keysWithout", { count: without })] : []), t("import.keysKeepHelp")])}
        {option(false, t("import.keysNew"), [t("import.keysNewHelp")])}
      </fieldset>
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={busy || keep === null}>
          {t("fileImport.start")}
        </Button>
      </div>
    </form>
  );
}
