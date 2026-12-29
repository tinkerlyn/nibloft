import { ConnectionError } from "../../connection/errors";
import type { NumberBy, NumberingPreview, SetPropertyMeaning } from "../../reuse/database";
import type { DatabaseTransport } from "./types";

/** Whether the server may have done it although no answer came. */
export const isUnsure = (error: unknown) =>
  error instanceof ConnectionError && (error.details.delivery === "unknown" || (error.details.delivery === undefined && ["timeout", "offline", "server_error"].includes(error.code)));

/** A setting that the server alone can carry out, on all rows at once: sent with a connection, and never kept in the queue. */
export abstract class OnlineWrites {
  private session: Promise<string> | undefined;
  /** A change without an answer. The same again goes out under the same name: the server doesn't do it twice. */
  private unsure: { change: string; generation: string; id: string } | undefined;

  constructor(
    protected readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
    private readonly context: () => Promise<{ generation: string; session: string } | undefined>,
    /** A new UUIDv7, by which the server knows a change again. */
    protected readonly newId?: () => string,
  ) {}

  abstract supported(): boolean;

  protected async signedIn<T>(ask: (session: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!this.supported() || !this.canRead()) throw new ConnectionError("cancelled", { delivery: "unsent" });
    const session = (this.session ??= this.transport.session());
    try {
      const answer = await ask(await session);
      if (!this.canRead()) throw new ConnectionError("cancelled");
      return answer;
    } catch (error) {
      // Another sign-in, or no connection: the next question asks for the session again.
      if (!signal?.aborted && this.session === session) this.session = undefined;
      throw error;
    }
  }

  /** `change` tells one from another: the same again is the same change, if the first had no answer. */
  protected async write(change: unknown, send: (write: { generation: string; id: string }, session: string) => Promise<void>): Promise<void> {
    const context = await this.context();
    if (!context || !this.newId) throw new ConnectionError("cancelled", { delivery: "unsent" });
    const { generation } = context;
    const name = JSON.stringify(change);
    const id = this.unsure?.change === name && this.unsure.generation === generation ? this.unsure.id : this.newId();
    this.unsure = undefined;
    try {
      await this.signedIn((session) => {
        // The server keeps what was done per sign-in: under another one it can't tell a repetition.
        if (session !== context.session) throw new ConnectionError("cancelled", { delivery: "unsent" });
        return send({ generation, id }, session);
      });
    } catch (error) {
      if (isUnsure(error)) this.unsure = { change: name, generation, id };
      throw error;
    }
  }
}

/** "Number per project" of an ID column. The server counts the rows and checks the keys, and gives every row its key in one go. */
export class Numbering extends OnlineWrites {
  supported() {
    return !!this.newId && !!this.transport.numbering && !!this.transport.setMeaning && this.transport.supportsItemKeys?.() === true;
  }

  preview(databaseId: string, propertyId: string, numberBy: NumberBy | undefined, signal?: AbortSignal): Promise<NumberingPreview> {
    return this.signedIn((session) => this.transport.numbering!(databaseId, propertyId, numberBy, session, signal), signal);
  }

  save(databaseId: string, propertyId: string, change: SetPropertyMeaning): Promise<void> {
    return this.write([databaseId, propertyId, change], (write, session) => this.transport.setMeaning!(databaseId, propertyId, change, write, session));
  }
}
