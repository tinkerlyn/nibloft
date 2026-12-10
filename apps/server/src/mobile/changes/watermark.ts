import { createHmac, timingSafeEqual } from "node:crypto";
import type { MobileCatalogClock, MobileCatalogWatermark } from "@nibloft/shared";

export function catalogWatermarks(secret: string) {
  function sign(userId: string, clock: MobileCatalogClock, frameCount: number) {
    return createHmac("sha256", secret)
      .update(JSON.stringify(["nibloft:catalog:watermark:v2", userId, clock.incarnation, clock.seq, frameCount]))
      .digest("base64url");
  }
  return {
    issue(userId: string, { incarnation, seq }: MobileCatalogClock, frameCount: number): MobileCatalogWatermark {
      return { incarnation, seq, frameCount, proof: sign(userId, { incarnation, seq }, frameCount) };
    },
    valid(userId: string, mark: MobileCatalogWatermark) {
      return timingSafeEqual(Buffer.from(mark.proof), Buffer.from(sign(userId, mark, mark.frameCount)));
    },
  };
}
