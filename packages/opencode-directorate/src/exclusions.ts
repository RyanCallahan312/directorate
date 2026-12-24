import { Schema } from "effect";

const LOCKFILES_EXCLUDED_FROM_DIFF =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|Gemfile\.lock|composer\.lock|flake\.lock)$/u;

const SECRETS =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.envrc|[^/]*\.(?:pem|key|p12|pfx|jks|keystore|tfvars|tfstate)|id_(?:rsa|ed25519|ecdsa|dsa)[^/]*|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|master\.key|[^/]*(?:credentials?|secrets?)[^/.]*(?:\.(?:json|ya?ml|toml|ini|env|txt|conf|cfg|properties|xml|enc|plist))?)$/iu;

const ENV_EXAMPLE = /(?:^|\/)\.env\.(?:example|sample|template)$/iu;

const GIT_METADATA_PATH = /(?:^|\/)\.git(?:\/|$)/iu;

const ARTIFACTS_EXCLUDED_FROM_DIFF = /(?:\.min\.(?:js|css)|\.map|\.snap)$/u;

export const isSecret = (path: string) =>
  GIT_METADATA_PATH.test(path) ||
  (SECRETS.test(path) && !ENV_EXAMPLE.test(path));

export const exclusionReason = (path: string): string | undefined => {
  if (isSecret(path)) {
    return "[REDACTED] secret-like path: content withheld";
  }

  if (LOCKFILES_EXCLUDED_FROM_DIFF.test(path)) {
    return "lockfile: review the manifest change instead";
  }

  if (ARTIFACTS_EXCLUDED_FROM_DIFF.test(path)) {
    return "generated or minified artifact";
  }

  return undefined;
};

export const DEPENDENCY_DIRS =
  /(?:^|\/)(?:node_modules|vendor|\.venv|venv|__pypackages__|bower_components|Pods|site-packages|\.bundle)\//u;

export const scopeOf = (paths?: readonly string[]) => {
  const pathspecs = (paths ?? [])
    .map((p) => p.replace(/\/+$/u, ""))
    .filter((p) => p !== "" && p !== ".");

  return pathspecs.length ? pathspecs : undefined;
};

export const inScope = (p: string, scope?: readonly string[]) =>
  !(scope !== undefined && scope.length > 0) ||
  scope.some((d) => p === d || p.startsWith(`${d}/`));

export class FileSelection extends Schema.Class<
  FileSelection,
  { readonly brand: unique symbol }
>("directorate/FileSelection")({
  paths: Schema.optional(Schema.Array(Schema.String)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
  untracked: Schema.Boolean,
}) {
  includes(path: string) {
    return (
      inScope(path, this.paths) &&
      !(
        this.exclude !== undefined &&
        this.exclude.length > 0 &&
        inScope(path, this.exclude)
      )
    );
  }
}
