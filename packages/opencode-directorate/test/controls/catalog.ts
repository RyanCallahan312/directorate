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
