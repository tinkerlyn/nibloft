import type { ReplicaFiles } from "../storage/driver";
import { child } from "../storage/layout";
import { Queue } from "../storage/transaction";
import { unfinishedImport, type ImportRecord } from "./jobs";

const safeId = /^[a-f0-9-]{36}$/;
const states = ["sending", "processing", "review", "done", "failed", "unknown", "cancelled"];
const retentionMs = 30 * 24 * 60 * 60 * 1000;

export class ImportJournal {
  private queue = new Queue();
  private stopped = false;

  constructor(
    private files: ReplicaFiles,
    private root: string,
    private account: string,
    private now = Date.now,
  ) {}

  directory(id: string) {
    if (!safeId.test(id)) throw new TypeError("Invalid import ID.");
    return child(this.root, id + ".files");
  }

  prepare(id: string) {
    return this.queue.add(async () => {
      this.active();
      await this.files.mkdir(this.root, true);
      this.active();
      const directory = this.directory(id);
      await this.files.mkdir(directory, true);
      return directory;
    });
  }

  private async snapshot(quarantine: boolean) {
    if (!(await this.files.exists(this.root))) return { names: [], records: [] };
    const names = await this.files.list(this.root);
    const records: ImportRecord[] = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!name.endsWith(".json") || !safeId.test(id)) continue;
      const path = child(this.root, name);
      try {
        const row = JSON.parse(await this.files.readText(path)) as ImportRecord;
        if (
          row.id !== id ||
          row.account !== this.account ||
          !states.includes(row.state) ||
          !Number.isFinite(row.startedAt) ||
          typeof row.destination?.workspaceId !== "string" ||
          !Array.isArray(row.files)
        )
          throw new Error("Invalid import journal record.");
        records.push(row);
      } catch {
        if (quarantine) await this.files.replace(path, child(this.root, id + ".bad"));
      }
    }
    return { names, records };
  }

  countUnfinished() {
    return this.queue.add(async () => {
      const { records } = await this.snapshot(false);
      return records.filter(unfinishedImport).length;
    });
  }

  read() {
    return this.queue.add(async () => {
      if (this.stopped) return [];
      const { names, records } = await this.snapshot(true);
      const cutoff = this.now() - retentionMs;
      let finished = 0;
      const kept: ImportRecord[] = [];
      for (const row of records.sort((a, b) => b.startedAt - a.startedAt)) {
        if (unfinishedImport(row) || (row.startedAt >= cutoff && finished++ < 50)) kept.push(row);
        else await this.files.remove(child(this.root, row.id + ".json"));
      }
      const keep = new Set(kept.filter(unfinishedImport).map(({ id }) => id + ".files"));
      for (const name of names) {
        const path = child(this.root, name);
        if (name.endsWith(".tmp") || (name.endsWith(".files") && !keep.has(name))) await this.files.remove(path);
        else if (keep.has(name)) {
          for (const entry of await this.files.list(path)) {
            if (entry.startsWith("upload-")) await this.files.remove(child(path, entry));
          }
        }
      }
      return kept;
    });
  }

  save(record: ImportRecord) {
    return this.queue.add(async () => {
      this.active();
      if (record.account !== this.account || !safeId.test(record.id)) throw new Error("Invalid import journal record.");
      await this.files.mkdir(this.root, true);
      this.active();
      const temporary = child(this.root, record.id + ".tmp");
      await this.files.remove(temporary);
      await this.files.writeText(temporary, JSON.stringify(record), true);
      await this.files.replace(temporary, child(this.root, record.id + ".json"));
    });
  }

  removeFiles(id: string) {
    return this.queue.add(async () => {
      if (!this.stopped) await this.files.remove(this.directory(id));
    });
  }

  end(preserve = false) {
    this.stopped = true;
    return this.queue.add(async () => {
      if (!preserve) await this.files.remove(this.root);
    });
  }

  private active() {
    if (this.stopped) throw new Error("The import account has ended.");
  }
}
