import { Schema } from "effect";

import { LensSchema } from "#ledger/entry.ts";
import type { Lens } from "#ledger/entry.ts";
import { isIterate, ModeSchema } from "#review/request.ts";
import type { Mode } from "#review/request.ts";

const IterateLensSchema = LensSchema.pick([
  "correctness",
  "security",
  "performance",
  "impact",
]);

const isIterateLens = Schema.is(IterateLensSchema);

const isDeepAudit = Schema.is(ModeSchema.pick(["deep-audit"]));

/** Whether a specialist may take `lens` in `mode`: iterate keeps to lenses that find defects today. */
export const modePermits = (mode: Mode, lens: Lens) =>
  !isIterate(mode) || isIterateLens(lens);

/** The lenses a specialist may take: permitted by the mode and not disabled in settings. */
export const permittedLenses = (
  mode: Mode,
  lensesOff: readonly string[] | undefined
) =>
  LensSchema.literals.filter(
    (lens) => modePermits(mode, lens) && !(lensesOff?.includes(lens) === true)
  );

type Rule = (
  mode: Mode,
  paths: readonly string[]
) => readonly string[] | undefined;

const always: Rule = () => [];

const inDeepAudit: Rule = (mode) => (isDeepAudit(mode) ? [] : undefined);

const touching =
  (surface: RegExp): Rule =>
  (_, paths) => {
    const touched = paths.filter((path) => surface.test(path));

    return touched.length ? touched : undefined;
  };

/** Which touched risk surface calls for each lens. */
const RULES = {
  architecture: inDeepAudit,
  correctness: always,
  docs: touching(/(?:^|\/)docs?\/|\.mdx?$/iu),
  impact: touching(
    /migrat|(?:^|\/)(?:api|schemas?|proto|contracts?)(?:\/|\.)|\.(?:sql|proto|graphql)$|openapi|(?:^|\/)package\.json$/iu
  ),
  ops: touching(
    /(?:^|\/)(?:dockerfile|docker-compose[^/]*|\.github|deploy|helm|k8s|terraform)(?:\/|$)/iu
  ),
  performance: touching(/cache|queue|pool|batch|stream|worker/iu),
  quality: inDeepAudit,
  security: touching(
    /auth|session|token|crypt|permission|acl|secret|password|login|oauth|jwt|cookie|cors|csrf/iu
  ),
  tests: touching(
    /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/iu
  ),
  ux: touching(
    /\.(?:tsx|jsx|vue|svelte|css|scss|html)$|(?:^|\/)(?:ui|components|cli)\//iu
  ),
} satisfies Record<Lens, Rule>;

/** The lenses whose risk surface `path` touches: the routing rules that name paths, applied to this one. */
export const riskSurfaces = (path: string) =>
  LensSchema.literals.filter(
    (lens) => (RULES[lens]("deep-audit", [path])?.length ?? 0) > 0
  );

export class LensRoute extends Schema.Class<
  LensRoute,
  { readonly brand: unique symbol }
>("directorate/LensRoute")({
  lens: LensSchema,
  paths: Schema.Array(Schema.String),
}) {}

const ROUTED_PATHS_SHOWN = 3;

/**
 * Deterministic risk-surface lens routing: one route per lens the touched paths call for, in lens
 * order, each for its own single-lens specialist. Correctness always routes and deep-audit adds
 * quality and architecture; a lens the mode does not permit, or settings disable, never routes.
 */
export const routeLenses = (
  mode: Mode,
  lensesOff: readonly string[] | undefined,
  paths: readonly string[]
): readonly LensRoute[] =>
  permittedLenses(mode, lensesOff).flatMap((lens) => {
    const touched = RULES[lens](mode, paths);

    return touched
      ? [LensRoute.make({ lens, paths: touched.slice(0, ROUTED_PATHS_SHOWN) })]
      : [];
  });

export const lensRoutingLine = (routes: readonly LensRoute[]) =>
  `Lens routing (one Auditor per lens, never two lenses in one): ${routes
    .map(({ lens, paths }) =>
      paths.length ? `${lens} (${paths.join(", ")})` : lens
    )
    .join(" · ")}.`;
