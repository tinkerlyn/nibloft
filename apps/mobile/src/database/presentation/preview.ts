import { ConnectionError } from "../../connection/errors";
import type { PresentationDocument, PresentationPreview } from "../../reuse/presentation";
import type { DatabaseTransport } from "../model/types";

/** What new conditions would do to the database's views: only the server knows all of them. Nothing is changed. */
export class ArrangementPreview {
  private session: Promise<string> | undefined;

  constructor(
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
  ) {}

  async ask(databaseId: string, document: PresentationDocument, signal?: AbortSignal): Promise<PresentationPreview> {
    if (!this.transport.presentationPreview || !this.canRead()) throw new ConnectionError("cancelled");
    const session = (this.session ??= this.transport.session());
    try {
      const preview = await this.transport.presentationPreview(databaseId, document, await session, signal);
      if (!this.canRead()) throw new ConnectionError("cancelled");
      return preview;
    } catch (error) {
      // Another sign-in, or no connection: the next question asks for the session again.
      if (!signal?.aborted && this.session === session) this.session = undefined;
      throw error;
    }
  }
}
