import { Data, Effect } from "effect";

/** The host refusing an input before queueing it: a typed failure, as OpenCode reports one. */
export class Refused extends Data.TaggedError("Refused")<{ message: string }> {}

/**
 * A host fault, armed on a session for the next moment it matches: `refuse` refuses the next admission (typed); `lost`
 * dies before queueing it, `uncertain` after; `ack` fails the first ship write after an accepted admission; `crash`
 * makes every ship write fail after one (the process is gone); `intent` fails the ship write that first names an input
 * the host has not seen.
 */
export type HostFault =
  | "refuse"
  | "lost"
  | "uncertain"
  | "ack"
  | "crash"
  | "intent";

/** Observes the error an admission's fault answers with. */
type Failed = (error: Error) => void;

export interface HostFaultsOptions {
  /** Observes each fault as it fires, and each ship write a fired `ack` or `crash` fails. */
  readonly fired?: () => void;
}

/**
 * The faults a fake host arms on its admissions and on the plugin's ship writes. Each is armed for one session and
 * fires once; a crash lasts until the plugin restarts.
 */
export const hostFaults = ({ fired }: HostFaultsOptions = {}) => {
  const armed = new Map<string, HostFault>();
  /** Sessions whose next ship write, the acknowledgement, fails. */
  const ack = new Set<string>();
  /** Sessions whose ship writes fail until the plugin restarts. */
  const crashed = new Set<string>();

  const take = (sessionID: string, fault: HostFault) => {
    if (armed.get(sessionID) !== fault) {
      return false;
    }

    armed.delete(sessionID);
    fired?.();

    return true;
  };

  return {
    /** An admission after the host queued it: it dies, or a later ship write's failure is armed. */
    afterQueue: (sessionID: string, failed?: Failed) =>
      Effect.suspend(() => {
        if (take(sessionID, "uncertain")) {
          const error = new Error("scripted admission lost after enqueue");
          failed?.(error);

          return Effect.sync(() => {
            throw error;
          });
        }

        if (take(sessionID, "ack")) {
          ack.add(sessionID);
        }

        if (take(sessionID, "crash")) {
          crashed.add(sessionID);
        }

        return Effect.void;
      }),
    armed,
    /** An admission before the host queues it: it is refused (typed), or dies. */
    beforeQueue: (sessionID: string, failed?: Failed) =>
      Effect.suspend(() => {
        if (take(sessionID, "refuse")) {
          const error = new Refused({
            message: "scripted refusal before enqueue",
          });

          failed?.(error);

          return Effect.fail(error);
        }

        if (take(sessionID, "lost")) {
          const error = new Error("scripted admission lost before enqueue");
          failed?.(error);

          return Effect.sync(() => {
            throw error;
          });
        }

        return Effect.void;
      }),
    /** Whether a ship write of the session fails until the plugin restarts. */
    crashed: (sessionID: string) => crashed.has(sessionID),
    /** The plugin restarted: a crash and a pending acknowledgement failure went with its process. */
    restart: () => {
      crashed.clear();
      ack.clear();
    },
    /**
     * The error a ship write of the session fails with, if it does: an intent (a write naming an input the host has not
     * seen) with `intent` armed, the acknowledgement write `ack` armed, or any write once crashed.
     */
    shipWrite: (sessionID: string, intent: boolean): Error | undefined => {
      if (intent && take(sessionID, "intent")) {
        return new Error("scripted storage write failure");
      }

      if (ack.delete(sessionID) || crashed.has(sessionID)) {
        fired?.();

        return new Error("scripted storage write failure");
      }

      return undefined;
    },
  };
};

export type HostFaults = ReturnType<typeof hostFaults>;
