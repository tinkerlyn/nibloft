import { useId } from "react";
import { numberFormat, t, type MemberStorage, type MessageKey } from "@nibloft/shared";
import { useMemberStorage, type MemberStorageView } from "../lib/client-policy";

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

export function formatStorage(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return numberFormat({ style: "unit", unit: UNITS[unit], unitDisplay: "short", maximumFractionDigits: unit > 1 ? 1 : 0 }).format(value);
}

interface Presentation {
  /** A titled section of a page, a box in a form, or closed under its title in a notice. */
  layout?: "section" | "box" | "details";
  /** Bytes the person is about to send, to warn when they seem not to fit. */
  adding?: number;
}

/**
 * The signed-in person's own part of a team's storage. Shows nothing where it doesn't apply or isn't known: other
 * spaces, older servers, offline. It is advice only, so it never disables an upload: the server checks each one.
 */
export function YourStorage({ workspaceId, ...presentation }: Presentation & { workspaceId?: string | null }) {
  const storage = useMemberStorage(workspaceId);
  return storage ? <StorageFigures storage={storage} {...presentation} /> : null;
}

export function StorageFigures({ storage, layout = "box", adding = 0 }: Presentation & { storage: MemberStorageView }) {
  const titleId = useId();
  const title = t("policy.storage.title");
  const body = storage === "checking" ? <p role="status">{t("policy.storage.checking")}</p> : <Figures storage={storage} adding={adding} />;
  if (layout === "details") {
    return (
      <details className="mt-1">
        <summary className="cursor-pointer">{title}</summary>
        <div className="mt-1 max-w-xl">{body}</div>
      </details>
    );
  }
  const box = "rounded-lg border border-neutral-200 p-3 text-sm dark:border-neutral-800";
  if (layout === "section") {
    return (
      <section aria-labelledby={titleId}>
        <h2 id={titleId} className="mb-3 text-lg font-semibold">
          {title}
        </h2>
        <div className={box}>{body}</div>
      </section>
    );
  }
  return (
    <div role="group" aria-labelledby={titleId} className={box}>
      <p id={titleId} className="mb-2 font-medium">
        {title}
      </p>
      {body}
    </div>
  );
}

function Figures({ storage, adding }: { storage: MemberStorage; adding: number }) {
  const { allocationBytes, usedBytes, reservedBytes, availableBytes } = storage;
  const figures: [MessageKey, string][] = [
    ["policy.storage.used", formatStorage(usedBytes)],
    // No allocation and an allocation of nothing are different answers.
    ["policy.storage.allocation", allocationBytes === null ? t("policy.storage.notAllocated") : formatStorage(allocationBytes)],
    ["policy.storage.uploading", formatStorage(reservedBytes)],
    ["policy.storage.available", availableBytes === null ? t("policy.storage.noLimit") : formatStorage(availableBytes)],
  ];
  const notes: MessageKey[] = [];
  if (allocationBytes === null) notes.push("policy.storage.sharedHelp");
  if (allocationBytes === 0) notes.push("policy.storage.zeroHelp");
  else if (allocationBytes !== null && usedBytes > allocationBytes) notes.push("policy.storage.overHelp");
  else if (availableBytes === 0) notes.push("policy.storage.fullHelp");
  notes.push("policy.storage.advice");
  const part = (bytes: number) => `${Math.min(100, (bytes / (allocationBytes || 1)) * 100)}%`;
  return (
    <>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        {figures.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs opacity-75">{t(label)}</dt>
            <dd className="font-medium wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      {/* The figures above say the same in words. */}
      {!!allocationBytes && (
        <div aria-hidden className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
          <div className="shrink-0 bg-blue-500" style={{ width: part(usedBytes) }} />
          <div className="shrink-0 bg-blue-300 dark:bg-blue-700" style={{ width: part(reservedBytes) }} />
        </div>
      )}
      {availableBytes !== null && adding > availableBytes && (
        <p role="status" className="mt-2 text-amber-700 dark:text-amber-300">
          {t("policy.storage.mayNotFit", { size: formatStorage(adding) })}
        </p>
      )}
      {notes.map((note) => (
        <p key={note} className="mt-2 text-xs opacity-75">
          {t(note)}
        </p>
      ))}
    </>
  );
}
