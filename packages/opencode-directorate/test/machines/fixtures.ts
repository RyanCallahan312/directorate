import { settlement } from "../../src/feature/dispatch/machine/machine.ts";
import { activation } from "./activation.ts";
import { binding } from "./binding.ts";
import { holding } from "./holding.ts";
import { observer } from "./observer.ts";
import { pump } from "./pump.ts";
import { review } from "./review.ts";
import type { LiveMachine } from "./rules.ts";
import { ship } from "./ship.ts";
import { station } from "./station.ts";

export const machines: readonly LiveMachine[] = [
  activation,
  pump,
  station,
  holding,
  review,
  binding,
  ship,
  observer,
];

// Dispatch takes pure steps from persisted runs; it does not receive actor events.
export const pureMachines = [{ exported: "settlement", machine: settlement }];
