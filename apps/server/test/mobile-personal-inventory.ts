const prefix = "/api/mobile/v1/personal";
export const personalInventory = [
  ["POST", "snapshot", "Yes", "Read the personal replica."],
  ["POST", "changes", "Yes", "Read changes to the personal replica."],
  ["POST", "comments/pages", "Yes", "Read changed comment heads for known pages."],
  ["GET", "comments/page", "Yes", "Read comment threads for one page."],
  ["POST", "commands", "No", "Apply queued personal edits."],
  ["GET", "timer/state", "Yes", "Read the account's timer."],
  ["POST", "timer/start", "No", "Apply a queued timer start."],
  ["POST", "timer/stop", "No", "Apply a queued timer stop."],
  ["POST", "timer/log", "No", "Apply a queued timer log."],
  ["POST", "timer/pause", "No", "Apply a queued timer pause."],
  ["POST", "timer/resume", "No", "Apply a queued timer resume."],
  ["POST", "timer/prefs", "No", "Apply queued timer preferences."],
].map(([method, path, online, reason]) => ({
  method,
  url: `${prefix}/${path}`,
  key: `${method} ${prefix}/${path}`,
  owner: "Personal",
  role: "Device",
  online,
  reason,
}));
