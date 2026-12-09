import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));

function* files(directory: string): Iterable<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    expect(entry.isSymbolicLink(), file).toBe(false);
    if (entry.isDirectory()) yield* files(file);
    else yield file;
  }
}

function inside(path: string): boolean {
  const local = relative(root, path);
  return !isAbsolute(local) && local.split(/[\\/]/).every((part) => part !== ".." && part !== "node_modules");
}

it("keeps all source imports relative and within the independent package", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(manifest.dependencies ?? {}).toEqual({});
  expect(manifest.peerDependencies ?? {}).toEqual({});
  expect(manifest.optionalDependencies ?? {}).toEqual({});
  expect(Object.keys(manifest.devDependencies).sort()).toEqual(["typescript", "vitest"]);
  for (const file of files(join(root, "src"))) {
    const content = readFileSync(file, "utf8");
    const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(content, true, true);
    for (const { fileName } of [...importedFiles, ...referencedFiles, ...typeReferenceDirectives]) checkSpecifier(file, fileName);
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      ) {
        const argument = node.arguments[0];
        if (!argument || !ts.isStringLiteralLike(argument)) throw new Error(`Computed source import in ${file}`);
        checkSpecifier(file, argument.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});

function checkSpecifier(file: string, specifier: string) {
  expect(specifier, file).toMatch(/^\.\.?\//);
  expect(inside(resolve(dirname(file), specifier)), file).toBe(true);
  const target = ts.resolveModuleName(specifier, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
  if (target) expect(inside(realpathSync(target.resolvedFileName)), file).toBe(true);
}
