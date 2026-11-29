// What a negative control is: one mutation that re-introduces one defect, and the tests that must fail under it.

/** One source transform: `find` must match exactly once in `file` (relative to the package), or the control is void. */
export interface Edit {
  readonly file: string;
  readonly find: string | RegExp;
  readonly replace: string;
}

/** A test that guards the rule, by file (relative to the package) and exact title. */
export interface Guard {
  readonly file: string;
  readonly title: string;
}

export interface Control {
  /** Short id, as `--only` takes it: P1, D3, L2, A5, … */
  readonly id: string;
  /** The safety rule the mutation breaks. */
  readonly rule: string;
  /** One line: what the mutation does to the code. */
  readonly mutation: string;
  readonly edits: readonly Edit[];
  /** Every one of these must fail under the mutation (and pass without it). */
  readonly guards: readonly Guard[];
  /** A run that outlives `timeoutMs`, or a guard that hits the per-test timeout, counts as caught: hanging is how the guard fails under this mutation. */
  readonly hangs?: boolean;
  /** How long the guarded run may take, mutation applied (default 90 s). */
  readonly timeoutMs?: number;
  /** Extra environment for the guarded run, such as a property suite's seed. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Set when no existing test catches the mutation: why not. The control still runs and is reported, but does not fail
   * the run; it fails the run only if its mutation no longer applies.
   */
  readonly knownGap?: string;
  /** Why a caught control is kept, when the defect it re-introduces is not reachable by an ordinary path. */
  readonly note?: string;
}

export const control = (c: Control) => c;
