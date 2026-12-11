import type { CellValue } from "../../reuse/database";

export class RatingConflict extends Error {
  constructor(readonly current: CellValue) {
    super("The rating changed before it could be saved.");
  }
}
