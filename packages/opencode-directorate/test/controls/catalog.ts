import { directiveRelay } from "./catalog/directive-relay.ts";
import { dispatchAgents } from "./catalog/dispatch-agents.ts";
import { dispatchSettlement } from "./catalog/dispatch-settlement.ts";
import { host } from "./catalog/host.ts";
import { mailroom } from "./catalog/mailroom.ts";
import { p1Coverage } from "./catalog/p1-coverage.ts";
import { packageContract } from "./catalog/package-contract.ts";
import { records } from "./catalog/records.ts";
import { reviewBinding } from "./catalog/review-binding.ts";
import { reviewBureau } from "./catalog/review-bureau.ts";
import { reviewEngine } from "./catalog/review-engine.ts";
import { reviewIntent } from "./catalog/review-intent.ts";
import { reviewMachine } from "./catalog/review-machine.ts";
import { seal } from "./catalog/seal.ts";
import { settings } from "./catalog/settings.ts";
import { station } from "./catalog/station.ts";

// Retired controls:
// KBOOT, KWRITE, KADOPT, KRENDER, SP3a, SP3b, SP7, P2a, P4, P6, D10, D11,
// F3a, A7, A7b, I1, I4, I4b, F5, H2b, N11, W5: the Ship loop and its
// stored state, admission, rendering, write ordering, and event share were removed.
// D2, D2b, Q9, V3: claim contention no longer requests handover or actor yield;
// D1 and D3 protect exclusive release and retention through drain.
// A3, B1, L3: Binding no longer restores pending intents or attempts takeover.
// P2b, L4: unattended wake and its host calls were removed.
// D7, I5, L2, N4/N4b/N4c: refresh, unattended deadline filing, and persisted
// epilogue debt were removed; explicit reporting still uses the guarded Review door.
// P3a, P3b, A8: Dispatch no longer reconstructs missed settlement from host
// history or uses host activity reads to classify a turn during that sweep.
// A2, A4, F3b, F4, Q1, Q2, Q6b, V1, W1, W2: the tap no longer marks gaps,
// reconciles missed events, or retains and replays an owed-event queue.
// I6, F2b, H4: boot no longer adopts reviews or reconstructs hints from them;
// F2 and Q7 protect the boot that still runs after command admission opens.
export const controls = [
  packageContract,
  ...p1Coverage,
  ...dispatchAgents,
  ...dispatchSettlement,
  ...directiveRelay,
  ...host,
  ...mailroom,
  ...records,
  ...reviewBinding,
  ...reviewBureau,
  ...reviewEngine,
  ...reviewIntent,
  ...reviewMachine,
  ...seal,
  ...settings,
  ...station,
];
