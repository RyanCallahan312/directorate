import { control } from "../control.ts";

const broadcastGuard = (assertionId: string) => ({
  assertionId,
  caseId: "intent-brief-broadcast",
  file: "test/plugin-core/intent-brief.test.ts",
  title:
    "every Auditor, Seat, and Compliance launch receives the frozen brief verbatim and no peer entries",
});

export const reviewIntent = [
  control({
    edits: [
      {
        file: "src/dispatch/launch.ts",
        find: "...(seal.brief && { prompt: withBrief(launch.prompt, seal.brief) }),",
        replace: "",
      },
    ],
    guards: [broadcastGuard("brief-reaches-worker")],
    id: "IB1",
    mutation: "launches go out without the intent brief",
    rule: "every Auditor, Seat, and Compliance assignment carries the frozen intent brief",
  }),
  control({
    edits: [
      {
        file: "src/review/brief.ts",
        find: "[prompt.trimEnd(), briefBlock(brief)].filter(Boolean)",
        replace:
          '[prompt.trimEnd(), briefBlock(brief), "Peer-only division finding"].filter(Boolean)',
      },
    ],
    guards: [broadcastGuard("brief-hides-peers")],
    id: "IB2",
    mutation: "every appended assignment gains a peer finding's title",
    rule: "an appended assignment carries the brief and no peer dossier entries",
  }),
];
