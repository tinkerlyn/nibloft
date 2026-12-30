/** When "remind me later" can be, for somebody who asks now: the keys of their names, and the times. */
export function laterChoices(now = new Date()): { key: "inAnHour" | "thisEvening" | "tomorrow" | "nextWeek"; at: Date }[] {
  const day = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { key: "inAnHour" as const, at: new Date(now.getTime() + 3600_000) },
    // Not when it is nearly evening, or evening already.
    ...(now.getHours() < 17 ? [{ key: "thisEvening" as const, at: day(0, 18) }] : []),
    { key: "tomorrow" as const, at: day(1, 9) },
    // On a Sunday that is tomorrow.
    ...(toMonday > 1 ? [{ key: "nextWeek" as const, at: day(toMonday, 9) }] : []),
  ];
}
