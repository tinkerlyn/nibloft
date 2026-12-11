import { createHmac, timingSafeEqual } from "node:crypto";
import type { MobileCatalogClock, MobileCatalogWatermark } from "@nibloft/shared";

export type CatalogProjectionClock = MobileCatalogClock & Pick<MobileCatalogWatermark, "metadataRevision">;

export function catalogWatermarks(secret: string) {
  function sign(userId: string, clock: CatalogProjectionClock, frameCount: number) {
    return createHmac("sha256", secret)
      .update(
        JSON.stringify([
          "nibloft:catalog:watermark:v2",
          userId,
          clock.incarnation,
          clock.seq,
          frameCount,
          ...(clock.metadataRevision ? [clock.metadataRevision] : []),
        ]),
      )
      .digest("base64url");
  }
  return {
    issue(userId: string, { incarnation, seq, metadataRevision }: CatalogProjectionClock, frameCount: number): MobileCatalogWatermark {
      const clock = { incarnation, seq, ...(metadataRevision ? { metadataRevision } : {}) };
      return { ...clock, frameCount, proof: sign(userId, clock, frameCount) };
    },
    valid(userId: string, mark: MobileCatalogWatermark) {
      return timingSafeEqual(Buffer.from(mark.proof), Buffer.from(sign(userId, mark, mark.frameCount)));
    },
  };
}
