import { Clock, Effect } from "effect";

const liveClock = Clock.Clock.defaultValue();

/** Keep a hung-test watchdog on wall time even when the test never advances its clock. */
export const wallSleep = (millis: number) =>
  Effect.sleep(millis).pipe(Effect.provideService(Clock.Clock, liveClock));
