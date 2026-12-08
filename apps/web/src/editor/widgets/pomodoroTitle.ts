/** Update the block's timer prefix, preserving the app title and any running plugin timer. */
export function withPomodoroPrefix(title: string, prefix: string) {
  const blockPrefix = /^\d+:\d{2} · [🍅☕] · /u;
  const pluginPrefix = /^(?:(?:\d+:)?\d{2}:\d{2} (?:⏱|🍅|☕) · )+/u;
  const leading = title.match(pluginPrefix)?.[0] ?? "";
  return leading + prefix + title.slice(leading.length).replace(blockPrefix, "");
}
