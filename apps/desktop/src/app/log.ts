// The app's log: one line per event, appended to a file in the system's logs folder (`app.getPath("logs")`: on macOS
// ~/Library/Logs/Nibloft, on Windows %APPDATA%\Nibloft\logs, on Linux ~/.config/Nibloft/logs), and to the console in
// development. Kept small: past `maxBytes` the file becomes `<name>.old.log` (replacing the previous one) and a new
// one starts, so at most two files ever stay. What goes in it must stay free of personal data: no addresses typed in
// the picker, no page contents.

import fs from "node:fs";
import path from "node:path";

export type LogLevel = "info" | "warn" | "error";

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface LogOptions {
  dir: string;
  /** "updates" → updates.log. */
  name: string;
  maxBytes?: number;
  console?: boolean;
  /** For tests. */
  now?: () => Date;
}

export const DEFAULT_MAX_BYTES = 512 * 1024;

/** One line: time, level, the message on a single line. */
export function formatLine(level: LogLevel, message: string, at: Date): string {
  return `${at.toISOString()} ${level.toUpperCase().padEnd(5)} ${message.replace(/\s*\n\s*/g, " | ")}\n`;
}

export function createLogger({ dir, name, maxBytes = DEFAULT_MAX_BYTES, console: toConsole = false, now = () => new Date() }: LogOptions): Logger {
  const file = path.join(dir, `${name}.log`);
  const old = path.join(dir, `${name}.old.log`);
  let size: number | null = null;

  const write = (level: LogLevel, message: string) => {
    const line = formatLine(level, message, now());
    const bytes = Buffer.byteLength(line);
    if (toConsole) (level === "info" ? console.log : console[level])(`[${name}] ${line.trimEnd()}`);
    try {
      if (size === null) {
        fs.mkdirSync(dir, { recursive: true });
        size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      }
      if (size > 0 && size + bytes > maxBytes) {
        fs.renameSync(file, old);
        size = 0;
      }
      fs.appendFileSync(file, line);
      size += bytes;
    } catch {
      // A log that can't be written (full disk, read-only folder) must not break what it was logging.
      size = null;
    }
  };

  return { info: (m) => write("info", m), warn: (m) => write("warn", m), error: (m) => write("error", m) };
}
