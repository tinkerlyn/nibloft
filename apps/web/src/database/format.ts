import { t, type MessageKey, type OptionColor, type PropertyType } from "@nibloft/shared";

export { formatCalc, formatDate, formatDateString, formatNumber, formatValue, numberFormatOf, parseNumberInput } from "@nibloft/shared";

export const typeLabel = (type: PropertyType) => t(`type.${type}` as MessageKey);

export const OPTION_CLASSES: Record<OptionColor, string> = {
  gray: "bg-neutral-200 text-neutral-800 dark:bg-neutral-700 dark:text-neutral-100",
  brown: "bg-amber-200/70 text-amber-900 dark:bg-amber-900/60 dark:text-amber-100",
  orange: "bg-orange-200 text-orange-900 dark:bg-orange-900/60 dark:text-orange-100",
  yellow: "bg-yellow-200 text-yellow-900 dark:bg-yellow-800/60 dark:text-yellow-100",
  green: "bg-green-200 text-green-900 dark:bg-green-900/60 dark:text-green-100",
  blue: "bg-blue-200 text-blue-900 dark:bg-blue-900/60 dark:text-blue-100",
  purple: "bg-purple-200 text-purple-900 dark:bg-purple-900/60 dark:text-purple-100",
  pink: "bg-pink-200 text-pink-900 dark:bg-pink-900/60 dark:text-pink-100",
  red: "bg-red-200 text-red-900 dark:bg-red-900/60 dark:text-red-100",
};

export const colorLabel = (color: OptionColor) => t(`color.${color}` as MessageKey);

export const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "CAD", "JPY"];
