import { intlLocale, numberFormat, type Locale, type MessageKey } from "../reuse/i18n";
import type { MemberStorage } from "../reuse/storage";
import type { Translate } from "../sidebar/model";

const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

/** "0 bytes", "48 kB", "1.4 GB". Bytes are in the long form, because the short English one is always "byte". */
export function formatStorage(bytes: number, locale: Locale) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return numberFormat(
    { style: "unit", unit: units[unit], unitDisplay: unit ? "short" : "long", maximumFractionDigits: unit > 1 ? 1 : 0 },
    intlLocale(locale),
  ).format(value);
}

/** The same four figures and notes as the browser. No allocation, one of 0 and no limit each read differently. */
export function describeStorage(storage: MemberStorage, t: Translate, locale: Locale, adding = 0) {
  const { allocationBytes, usedBytes, reservedBytes, availableBytes } = storage;
  const size = (bytes: number) => formatStorage(bytes, locale);
  const figures = [
    { label: t("policy.storage.used"), value: size(usedBytes) },
    { label: t("policy.storage.allocation"), value: allocationBytes === null ? t("policy.storage.notAllocated") : size(allocationBytes) },
    { label: t("policy.storage.uploading"), value: size(reservedBytes) },
    { label: t("policy.storage.available"), value: availableBytes === null ? t("policy.storage.noLimit") : size(availableBytes) },
  ];
  const notes: MessageKey[] = [];
  if (allocationBytes === null) notes.push("policy.storage.sharedHelp");
  if (allocationBytes === 0) notes.push("policy.storage.zeroHelp");
  else if (allocationBytes !== null && usedBytes > allocationBytes) notes.push("policy.storage.overHelp");
  else if (availableBytes === 0) notes.push("policy.storage.fullHelp");
  notes.push("policy.storage.advice");
  return {
    figures,
    warning: availableBytes !== null && adding > availableBytes ? t("policy.storage.mayNotFit", { size: size(adding) }) : undefined,
    notes: notes.map((key) => t(key)),
  };
}
