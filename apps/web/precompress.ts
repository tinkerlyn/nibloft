import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Plugin } from "vite";

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

const COMPRESSIBLE = /\.(?:m?js|css|svg|json|wasm|ttf)$/;
const MIN_BYTES = 1024;

/**
 * Writes compressed copies (.br and .gz) beside the built files, which the server sends to browsers that take them.
 * Not of index.html and the web manifest, which the server makes for each request, nor of the licence notices, which
 * the Docker image replaces after the build.
 */
export function precompress(): Plugin {
  return {
    name: "nibloft-precompress",
    apply: "build",
    writeBundle: {
      // After the plugins that still change files.
      order: "post",
      sequential: true,
      async handler({ dir }) {
        const files = await fs.readdir(dir!, { recursive: true });
        await Promise.all(
          files
            .filter((file) => COMPRESSIBLE.test(file))
            .map(async (name) => {
              const file = path.join(dir!, name);
              const data = await fs.readFile(file);
              if (data.length < MIN_BYTES) return;
              const [br, gz] = await Promise.all([
                brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
                gzipped(data, { level: 9 }),
              ]);
              if (br.length < data.length) await fs.writeFile(`${file}.br`, br);
              if (gz.length < data.length) await fs.writeFile(`${file}.gz`, gz);
            }),
        );
      },
    },
  };
}
