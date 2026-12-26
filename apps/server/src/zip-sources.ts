import fs from "node:fs";
import { finished, Readable } from "node:stream";
import type yazl from "yazl";

/**
 * Adds files to an archive that is sent while it is written. yazl pipes a stream it is given without listening to its
 * errors, and leaves it open when the archive is given up: a transfer from the bucket that broke off was an error nobody
 * handled, which ends the process. Here a file that can't be read to its end ends the archive with that error, and an
 * archive that ends early (the reader left) closes the file being read. To be called once per archive.
 */
export function zipSources(zip: yazl.ZipFile) {
  const output = zip.outputStream as Readable;
  let reading: Readable | undefined;
  output.once("close", () => reading?.destroy());
  zip.on("error", (error) => output.destroy(error as Error));

  /** `open` is called when the file's turn comes; one that is missing (null) is left empty. */
  function addStream(name: string, open: () => Promise<Readable | null>, options: Partial<yazl.ReadStreamOptions> = {}) {
    zip.addReadStreamLazy(name, options, (use) => {
      if (output.destroyed) return;
      open()
        .then((opened) => {
          const source = opened ?? Readable.from([]);
          // Left while the file was being opened.
          if (output.destroyed) return void source.destroy();
          reading = source;
          finished(source, { writable: false }, (error) => error && output.destroy(error));
          use(null, source);
        })
        .catch((error: Error) => output.destroy(error));
    });
  }

  /** A file of the disk, with its date and mode. */
  function addFile(file: string, name: string, options: { compress?: boolean } = {}) {
    const { size, mode, mtime } = fs.statSync(file);
    addStream(name, async () => fs.createReadStream(file), { ...options, size, mode, mtime });
  }

  return { addStream, addFile };
}
