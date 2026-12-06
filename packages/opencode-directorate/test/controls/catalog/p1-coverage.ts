import { regression } from "../control.ts";

const observation = "src/review/observation.ts";

const observationGuard = {
  file: "test/review-services/review-observe-handover.test.ts",
  title:
    "remote observation suppresses equal decoded seals and still emits phase and content changes",
};

export const p1Coverage = [
  regression({
    edits: [
      {
        file: observation,
        find: "(a.seal === b.seal || sameSeal(a.seal, b.seal)) &&\n          samePhase(a.phase, b.phase)",
        replace: "a.seal === b.seal && samePhase(a.phase, b.phase)",
      },
    ],
    guards: [
      {
        ...observationGuard,
        failure: "equal decoded seal is suppressed at the same phase",
      },
    ],
    id: "P13",
    mutation: "compare seals by reference only",
    rule: "equal independently decoded committed seals do not emit twice at a fixed phase",
  }),
  regression({
    edits: [
      {
        file: observation,
        find: "(a.seal === b.seal || sameSeal(a.seal, b.seal)) &&\n          samePhase(a.phase, b.phase)",
        replace: "a.seal === b.seal || sameSeal(a.seal, b.seal)",
      },
    ],
    guards: [
      {
        ...observationGuard,
        failure: "unchanged seal emits on both phase boundaries",
      },
    ],
    id: "P14",
    mutation: "compare the seal without comparing phases",
    rule: "remote observation shows drain and lockdown even when the seal data is unchanged",
  }),
  regression({
    edits: [
      {
        file: "src/seal/coverage.ts",
        find: "regions.every((region, index) => region === seal.regions[index])\n    ? seal\n    : seal.withContainment(seal.containment.withRegions(regions))",
        replace: "seal.withContainment(seal.containment.withRegions(regions))",
      },
    ],
    guards: [
      {
        failure: "an identical reader receipt writes nothing",
        file: "test/ship-lifecycle/station.test.ts",
        title:
          "repeating an explicit diff read or coverage disposition does not rewrite the seal",
      },
    ],
    id: "P15",
    mutation:
      "rebuild the seal after unchanged read receipts and coverage dispositions",
    rule: "an unchanged coverage update keeps identity and avoids a physical seal write",
  }),
  regression({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: "parentHint === undefined ? session : yield* readInfo()",
        replace: "yield* readInfo()",
      },
    ],
    guards: [
      {
        failure: "cold child fallback reads session.get exactly once",
        file: "test/pure-seal/session-routing.test.ts",
        title:
          "active session routing reads a cold child once and a parent-hint hit zero times",
      },
    ],
    id: "P16",
    mutation: "reread the host session when checking the cold child's agent",
    rule: "routing reuses the host read for both parent and child agent",
  }),
];
