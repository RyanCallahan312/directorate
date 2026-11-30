import assert from "node:assert/strict";
import { test } from "node:test";

import { Arbitrary, DateTime, Effect, Result, Schema } from "effect";

import { Actor } from "../src/feature/agents/agent.ts";
import {
  adjudicateVerdict,
  decide,
  reopen,
  resolvedTarget,
  unresolved,
  verdictError,
} from "../src/feature/ledger/decide.ts";
import {
  Carried,
  CarriedStatusSchema,
  Entry,
  EntryStatusSchema,
  Ledger,
  SeveritySchema,
  Verdict,
  VerdictKindSchema,
  nthEntryId,
} from "../src/feature/ledger/entry.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { Anchor } from "../src/seal/region.ts";
import { check } from "./property.ts";

const LedgerTrial = Schema.Struct({
  actor: Schema.Literals([
    "directorate_auditor",
    "directorate_compliance",
    "directorate_liaison",
    "unrecognized",
  ]),
  claim: Schema.Struct({
    evidence: Schema.Boolean,
    of: Schema.optionalKey(Schema.Literals([1, 2, 3, 4, 8])),
    severity: Schema.optionalKey(SeveritySchema),
    verdict: VerdictKindSchema,
  }),
  entries: Schema.Array(
    Schema.Struct({
      carried: Schema.optionalKey(CarriedStatusSchema),
      liaison: Schema.Boolean,
      severity: SeveritySchema,
      status: EntryStatusSchema,
      verified: Schema.optionalKey(SeveritySchema),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  sameSession: Schema.Boolean,
});

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const first = SessionIdSchema.make("ses_one");
const second = SessionIdSchema.make("ses_two");

const decider = Actor.make({
  agent: "directorate_compliance",
  session: second,
});

const makeEntry = (
  raw: (typeof LedgerTrial.Type.entries)[number],
  index: number
) =>
  Entry.make({
    anchor: Anchor.make({ endLine: 1, line: 1, path: "a.ts", side: "new" }),
    carried: raw.carried
      ? Carried.make({ id: nthEntryId(8), status: raw.carried })
      : undefined,
    consequence: "problem",
    createdAt: at,
    evidence: [],
    id: nthEntryId(index + 1),
    kind: "defect",
    lens: "correctness",
    quote: "let x = 1;",
    raisedBy: Actor.make({
      agent: raw.liaison ? "directorate_liaison" : "directorate_auditor",
      session: first,
    }),
    severity: raw.severity,
    status: raw.status,
    title: "example",
    trigger: "input",
    verdicts: [
      Verdict.make({
        at,
        by: decider,
        evidence: [],
        rationale: "evidence",
        severity: raw.verified,
        verdict: "confirmed",
      }),
      Verdict.make({
        at,
        by: decider,
        evidence: [],
        of: nthEntryId(index === 0 ? 2 : index),
        rationale: "same cause",
        verdict: "duplicate",
      }),
    ],
  });

test("new verdict rules and verification-generation transitions agree with the old policy for 10,000 cases", async () => {
  await Effect.runPromise(
    check(
      Arbitrary.schema(LedgerTrial),
      ({ actor, claim: raw, entries, sameSession }) => {
        const by = Actor.make({
          agent: actor,
          session: sameSession ? first : second,
        });

        const ledger = Ledger.make({
          entries: entries.map(makeEntry),
          notes: [],
        });

        const [entry] = ledger.entries;
        assert.ok(entry);

        const claim = {
          evidence: raw.evidence ? ["a.ts:1"] : [],
          of: raw.of === undefined ? undefined : nthEntryId(raw.of),
          severity: raw.severity,
          verdict: raw.verdict,
        };

        const actual = adjudicateVerdict(entry, by, claim, ledger);
        assert.equal(
          Result.isFailure(actual) ? actual.failure.message : undefined,
          verdictError(entry, by, claim, ledger)
        );

        const decided = entry.decided(
          Verdict.make({ ...claim, at, by, rationale: "recorded" })
        );

        assert.deepEqual(
          ledger.recordDecision(decided),
          decide(ledger, decided)
        );
        assert.deepEqual(ledger.unresolvedEntries(), unresolved(ledger));

        for (const candidate of ledger.entries) {
          assert.equal(
            ledger.duplicateRoot(candidate),
            resolvedTarget(ledger, candidate)
          );
          assert.deepEqual(
            candidate.reopenVerification("drift"),
            reopen(candidate, "drift")
          );
        }

        return true;
      },
      { runs: 10_000, seed: 10_817 }
    )
  );
});
