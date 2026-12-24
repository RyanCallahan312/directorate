import { Predicate } from "effect";
// What a negative control is: one mutation that re-introduces one defect, and the tests that must fail under it.

/** One source transform: `find` must match exactly once in `file` (relative to the package), or the control is void. */
export interface Edit {
  readonly file: string;
  readonly find: string | RegExp;
  readonly replace: string;
}

/** Keep the source text legible without pinning its indentation. */
const sourceAnchor = (find: string) => {
  const [first = "", ...rest] = find
    .split(/\r?\n/u)
    .map((line) => RegExp.escape(line.trim()));

  const continuation = rest
    .map((line, index) =>
      line === "" && index === rest.length - 1
        ? String.raw`\r?\n`
        : String.raw`[ \t\r\n]*${line}`
    )
    .join("");

  return new RegExp(first + continuation, "u");
};

/**
 * A test that guards the rule, by package-relative file and registration.
 * Use caseId and assertionId for new or updated runtime contract guards.
 */
export type Guard = {
  readonly file: string;
  /** Human-readable title, also the exact registration for legacy guards. */
  readonly title: string;
} & (
  | {
      /** Legacy pin: distinguishing text from the expected failure. */
      readonly failure: string;
      readonly caseId?: never;
      readonly assertionId?: never;
    }
  | {
      /** Matches a [case:...] prefix on the test title, independently of its wording. */
      readonly caseId: string;
      /** Matches an [assert:...] prefix on the primary assertion message. */
      readonly assertionId: string;
      readonly failure?: never;
    }
);

export interface CompileGuard {
  /** Package-relative `.ts.txt` twins under `test/controls/fixtures/`. */
  readonly positive: string;
  readonly negative: string;
  /** The only allowed diagnostic, starting inside this unique span of the negative twin. */
  readonly code: number;
  readonly operation: string;
}

/**
 * A contract protects a user-, host-, or storage-visible safety, security, fail-closed,
 * or durability promise. It must survive internal refactors unless the product contract changes.
 * A regression guards a historical bug site or specific internal wiring. It can be retired
 * when that mechanism is replaced, with a rationale recorded in `catalog.ts`.
 */
type ControlTier = "contract" | "regression";

interface Rule {
  /** Short id, as `--only` takes it: P1, D3, L2, A5, … */
  readonly id: string;
  readonly tier: ControlTier;
  /** The safety rule the mutation breaks. */
  readonly rule: string;
  /** One line: what the mutation does to the code. */
  readonly mutation: string;
  /** How long the guarded run may take, mutation applied (default 90 s). */
  readonly timeoutMs?: number;
  /** Extra environment for the guarded run, such as a property suite's seed. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Set when the pinned guards do not catch the mutation: why not. The control still runs and is reported, but an
   * uncaught mutation does not fail the run unless CI is strict. Invalid pins and harness failures always fail.
   */
  readonly knownGap?: string;
  /** Why a caught control is kept, when the defect it re-introduces is not reachable by an ordinary path. */
  readonly note?: string;
}

type Mutation =
  | {
      readonly edits: readonly Edit[];
      /** Every one must fail under the mutation and pass without it. */
      readonly guards: readonly Guard[];
      readonly compile?: never;
    }
  | {
      readonly edits: readonly [];
      readonly guards: readonly [];
      readonly compile: CompileGuard;
    };

export type Control = Rule & Mutation;

type Definition = Omit<Rule, "tier"> & Mutation;

const define =
  (tier: ControlTier) =>
  (definition: Definition): Control => {
    if (definition.compile !== undefined) {
      return { ...definition, tier };
    }

    return {
      ...definition,
      edits: definition.edits.map((edit) =>
        Predicate.isRegExp(edit.find)
          ? edit
          : { ...edit, find: sourceAnchor(edit.find) }
      ),
      tier,
    };
  };

/** Define a control for a product promise that must survive changes to the mechanism. */
export const control = define("contract");

/** Define a control for a historical bug site or specific internal wiring. */
export const regression = define("regression");
