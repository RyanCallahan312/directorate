import { dispatchAgents } from "./catalog/dispatch-agents.ts";
import { host } from "./catalog/host.ts";
import { mailroom } from "./catalog/mailroom.ts";
import { packageContract } from "./catalog/package-contract.ts";
import { records } from "./catalog/records.ts";
import { reviewBinding } from "./catalog/review-binding.ts";
import { reviewBureau } from "./catalog/review-bureau.ts";
import { reviewMachine } from "./catalog/review-machine.ts";
import { seal } from "./catalog/seal.ts";
import { settings } from "./catalog/settings.ts";
import { shipMachine } from "./catalog/ship-machine.ts";
import { shipOffice } from "./catalog/ship-office.ts";
import { station } from "./catalog/station.ts";

// Retired controls and the promises that remain:
// D2b: supported activations cannot take a hydrating writer's claim; D2 tests that handover.
// I5: arming is wiring, not a promise; D7 and L2 exercise unattended filing and recovery.
// KRENDER: exact counter increments are private; KADOPT protects ordering, D10 protects render/delete.
// N4/N4b/N4c: refresh, report, and unattended filing need their effects, not named machine leaves.
// The behavioral review suites plus D7/L2 witness those effects without selecting state names.
export const controls = [
  packageContract,
  ...dispatchAgents,
  ...host,
  ...mailroom,
  ...records,
  ...reviewBinding,
  ...reviewBureau,
  ...reviewMachine,
  ...seal,
  ...settings,
  ...shipMachine,
  ...shipOffice,
  ...station,
];
