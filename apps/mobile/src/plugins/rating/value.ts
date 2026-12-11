// The web's rating.stars plugin has one format: five gold stars backed by text.
export const ratingMaximum = 5;

export function readRating(value: unknown): number {
  return typeof value === "string" ? Math.max(0, Math.min(ratingMaximum, Number(value) || 0)) : 0;
}

export type RatingEdit = { tap: number } | { drag: number } | { step: -1 | 1 } | { cycle: true };

export function ratingEdit(current: unknown, edit: RatingEdit): string | null | undefined {
  const rating = readRating(current);
  if ("cycle" in edit) return rating === ratingMaximum ? null : String(Math.floor(rating) + 1);
  if ("step" in edit) {
    const target = (edit.step === -1 ? Math.ceil(rating) : Math.floor(rating)) + edit.step;
    if (target < 0 || target > ratingMaximum) return;
    return target ? String(target) : null;
  }
  const target = "tap" in edit ? edit.tap : edit.drag;
  if (!Number.isInteger(target) || target < 1 || target > ratingMaximum) return;
  return "tap" in edit && rating === target ? null : String(target);
}

export function validRatingWrite(value: unknown) {
  return value === null || (typeof value === "string" && /^[1-5]$/.test(value));
}

export function starAt(x: number, width: number) {
  return Math.max(1, Math.min(ratingMaximum, Math.ceil((x / width) * ratingMaximum)));
}

// A double tap on one star is one selection. A subsequent deliberate tap can clear it.
export function ratingTapGuard() {
  let previous: { star: number; time: number } | undefined;
  return (star: number, time: number) => {
    if (previous?.star === star && time - previous.time < 300) return false;
    previous = { star, time };
    return true;
  };
}
