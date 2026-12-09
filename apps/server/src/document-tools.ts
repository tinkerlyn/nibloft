import { execFile } from "node:child_process";
import { promisify } from "node:util";

export class DocumentQueueFull extends Error {}

/** Slots pass directly to queued jobs so newcomers cannot overtake them. */
export function createDocumentQueue(concurrency: number, maxQueued: number, maxWait: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function <T>(job: () => Promise<T>): Promise<T> {
    if (active < concurrency) active++;
    else {
      if (waiting.length >= maxQueued) throw new DocumentQueueFull();
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(resume), 1);
          reject(new DocumentQueueFull());
        }, maxWait);
        waiting.push(resume);
      });
    }

    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const schedule = createDocumentQueue(2, 8, 15_000);
const exec = promisify(execFile);

function run(cmd: "pdfinfo" | "pdftoppm" | "pdftotext" | "tesseract", args: string[], timeout: number, maxBuffer = 1024 * 1024) {
  return exec(cmd, args, { timeout, maxBuffer, encoding: "buffer", env: { ...process.env, LC_ALL: "C" }, killSignal: "SIGKILL" });
}

/** Reader jobs take a slot before downloading a file from a bucket. */
export function withDocumentTool<T>(job: (exec: typeof run) => Promise<T>): Promise<T> {
  return schedule(() => job(run));
}

export async function inspectPdf(exec: typeof run, file: string, pagesToMeasure?: number) {
  const args = pagesToMeasure ? ["-box", "-f", "1", "-l", String(pagesToMeasure), file] : [file];
  const { stdout } = await exec("pdfinfo", args, 10_000);
  const info = stdout.toString();
  const count = Number(/^Pages:\s+(\d+)[ \t]*$/m.exec(info)?.[1]);
  const longestEdges = new Map<number, number>();
  for (const [, page, box] of info.matchAll(/^Page[ \t]+(\d+)[ \t]+MediaBox:[ \t]+([^\r\n]+)/gm)) {
    const [left, bottom, right, top] = box.trim().split(/\s+/).map(Number);
    const edge = Math.max(right - left, top - bottom);
    if (Number.isFinite(edge) && edge > 0) longestEdges.set(Number(page), edge);
  }
  return { count: Number.isSafeInteger(count) && count > 0 ? count : null, longestEdges, encrypted: /^Encrypted:[ \t]+yes\b/im.test(info) };
}
