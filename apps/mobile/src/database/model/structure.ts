import type { SetStructure } from "../../reuse/links";
import { OnlineWrites } from "./numbering";

/**
 * Sub-items, dependencies and the other kinds of links, switched on and off for a whole database. The server reads and
 * writes the links of all rows in one go, also of row templates and of rows in the trash, which are on no iPad: so nothing
 * made here could say what comes of it, and it waits for a connection.
 */
export class LinkKindsWriter extends OnlineWrites {
  supported() {
    return !!this.newId && !!this.transport.setStructure && this.transport.supportsStructure?.() === true;
  }

  save(databaseId: string, change: SetStructure): Promise<void> {
    return this.write([databaseId, change], (write, session) => this.transport.setStructure!(databaseId, change, write, session));
  }
}
