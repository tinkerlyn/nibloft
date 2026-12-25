import type { SqlConnection } from "../../../src/storage/driver";
import { between } from "../../storage/node-driver";

/**
 * A disk that fails under the replica, at the database driver, so the same way whatever the sources above it look like:
 * one statement of a write or its commit fails, and SQLite rolls the write back (`fail`); or it goes through and its
 * answer is an error (`lost`): a lost commit is on the disk, and the app hears that it failed. Unlike a rejected
 * `replica.write`, the write's own code has run by then: an open page has applied the body. Import it before a replica opens.
 */
export type DiskWrite = {
  id: number;
  /** The statements so far. */
  sql: string[];
};
type Answer = "fail" | "lost" | undefined;
type Rule = (write: DiskWrite, at: number | "commit", sql: string) => Answer;
export const disk: { rule?: Rule } = {};

/** The write stores a page's downloaded body. */
export const storesBody = ({ sql }: DiskWrite) => sql.some((statement) => statement.includes("UPDATE download_pages SET version = ?"));
/** The write stores a row of the editor: typing, a repair, or the row a recovery text comes from. */
export const storesRow = ({ sql }: DiskWrite) => sql.some((statement) => statement.includes("INSERT INTO document_edits"));

let writes = 0;
between.wrap = (connection): SqlConnection => {
  let write: DiskWrite | undefined;
  const broken = () => new Error("disk I/O error");
  const statement = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
    if (!write) return run();
    const answer = disk.rule?.(write, write.sql.length, sql);
    write.sql.push(sql);
    if (answer === "fail") throw broken();
    const result = await run();
    if (answer === "lost") throw broken();
    return result;
  };
  const commit = async (run: () => Promise<void>, check?: () => void) => {
    const answer = write && disk.rule?.(write, "commit", "COMMIT");
    if (answer === "fail") {
      check?.();
      throw broken();
    }
    await run();
    write = undefined;
    if (answer === "lost") throw broken();
  };
  return {
    ...connection,
    async exec(sql) {
      if (sql === "COMMIT" && write) return commit(() => connection.exec(sql));
      await connection.exec(sql);
      if (sql === "BEGIN IMMEDIATE") write = { id: ++writes, sql: [] };
      else if (sql === "ROLLBACK") write = undefined;
    },
    commitGuarded: (check) => commit(() => connection.commitGuarded(check), check),
    run: (sql, args) => statement(sql, () => connection.run(sql, args)),
    all: (sql, args) => statement(sql, () => connection.all(sql, args)),
  };
};
