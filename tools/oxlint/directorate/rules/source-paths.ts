import path from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = new URL(
  "../../../../packages/opencode-directorate/",
  import.meta.url
);

export const srcRoot = fileURLToPath(new URL("src/", packageRoot));

export const normalizeSeparators = (filename: string) =>
  filename.replaceAll("\\", "/");

export const isSourcePath = (file: string) =>
  file !== "" &&
  file !== "." &&
  file !== ".." &&
  !file.startsWith("../") &&
  !path.posix.isAbsolute(file);

export const sourcePathOf = (cwd: string, filename: string) =>
  normalizeSeparators(
    path.relative(srcRoot, path.resolve(cwd, normalizeSeparators(filename)))
  );

export const relativeSpecifier = /^\.\.?(?:\/|$)/u;

export const localPathOf = (
  file: string,
  specifier: string
): string | undefined => {
  const normalized = normalizeSeparators(specifier);

  if (normalized.startsWith("#")) {
    return normalized.slice(1);
  }

  if (relativeSpecifier.test(normalized)) {
    return path.posix.join(path.posix.dirname(file), normalized);
  }

  return undefined;
};
