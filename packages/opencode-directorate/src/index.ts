// The Directorate's composition root. A Liaison session seals a target (directorate_seal), works through the budget's
// phases (normal → drain → locked), and leaves through directorate_report's protocol gates, or its review files for it
// past the deadline; Auditors, Seats, and Compliance run beside it. Each slice registers its own tools, hooks, and
// commands; this module builds the Layers, registers the slices in order, connects the handles they hand each other,
// and starts the activation's Station with the duties it does through them.
import { Plugin } from "@opencode/plugin/effect";
import { Clock, Effect, Layer, Option, Schema } from "effect";

import { registerAccess, registerBundled } from "./feature/agents/agents.ts";
import {
  applySessionEvent,
  isSessionEvent,
  registerDispatch,
  SessionEventTypeSchema,
  waitTool,
} from "./feature/dispatch/dispatch.ts";
import { ledgerTools } from "./feature/ledger/ledger.ts";
import { registerReport } from "./feature/report/report.ts";
import {
  configureRpc,
  configureTool,
  SettingsStore,
} from "./feature/settings/settings.ts";
import { ignore } from "./platform/error.ts";
import { SessionIdSchema } from "./platform/host-id.ts";
import {
  adapter,
  Claims,
  Git,
  Host,
  Leased,
  Mailroom,
  nodeLayer,
  Refused,
  Station,
  StationDuties,
  stationDuties,
  ToolCatalog,
  Worktree,
} from "./platform/platform.ts";
import {
  exportCommand,
  exportTools,
  Granted,
  LeaseOutcomeSchema,
  Records,
  ServerLease,
  StateRoot,
} from "./records/records.ts";
import type { ActiveSeal } from "./records/records.ts";
import { readTools, Sessions } from "./seal/seal.ts";
import {
  bureauLayer,
  reviewCommand,
  ReviewBureau,
  reviewTools,
  sessionPrefix,
} from "./workflow/review/review.ts";
import { registerShip } from "./workflow/ship/ship.ts";

/** The sessions a host event names: its own, and a new child's parent. */
const decodeSessions = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({
      parentID: Schema.optional(SessionIdSchema),
      sessionID: SessionIdSchema,
    }),
  })
);

const register = Effect.fn("Directorate.register")(function* register() {
  const host = yield* Host;
  const bureau = yield* ReviewBureau;
  const lease = yield* ServerLease;
  const station = yield* Station;
  const store = yield* Records;
  const sessions = yield* Sessions;
  const services = yield* Effect.context<Services>();
  const { command, tools } = yield* adapter<Services>();
  const loadedAt = yield* Clock.currentTimeMillis;

  yield* registerBundled();
  yield* configureRpc();
  const ship = yield* registerShip();

  // The deadline filing and a replaced review file through report's unattended filer.
  const report = yield* registerReport();
  yield* bureau.arm(loadedAt, report.autoReport);

  // Abandoning files through report; a new seal goes to the ship loop, which may own it.
  const seal = yield* reviewTools(report.autoReport, ship.sealed);

  yield* host.command.transform((editor) => {
    editor.add(command(exportCommand(host)));
    editor.add(command(reviewCommand(host)));
    editor.add(command(ship.command));
  });

  // The tool list is part of the prompt prefix: keep this order. Declared in the ToolCatalog before any hook registers.
  const toolList = yield* tools((tool) => {
    readTools(tool);
    ledgerTools(tool);
    configureTool(tool);
    exportTools(tool);
    seal.tools(tool);
    report.reportTool(tool);
    waitTool(tool);
  });

  yield* host.tool.transform(toolList);

  yield* registerDispatch();
  // Registered after the ship loop's own context hook, which runs first.
  yield* sessionPrefix();
  yield* registerAccess();

  // The activation's lifecycle: the server lease, the boot scan, and the one ordered session-event tap, in which the
  // ship loop hears each event before the review's runs take theirs.
  yield* station.start.pipe(
    Effect.provideService(
      StationDuties,
      stationDuties(
        lease.acquire.pipe(
          Effect.map(
            LeaseOutcomeSchema.match({
              Granted: ({ token }) => Leased.make({ token }),
              HeldElsewhere: (held) =>
                held.host === undefined
                  ? Refused.make({ pid: held.pid })
                  : Refused.make({ host: held.host, pid: held.pid }),
            })
          )
        ),
        (token) => lease.lost(Granted.make({ token })),
        Effect.all(
          [
            bureau.boot,
            ship.adopt,
            seal.recover,
            store.gc().pipe(ignore("old seal cleanup failed", "Warn")),
          ],
          { discard: true }
        ),
        // Ships adopted at boot reconcile on their own watch; ships live through a dropped stream reconcile at once.
        (resubscribed) =>
          resubscribed
            ? Effect.all([ship.gap, bureau.gap], { discard: true })
            : bureau.gap,
        host.event.subscribe({
          types: [...SessionEventTypeSchema.literals, "location.shutdown"],
        }),
        (event) =>
          isSessionEvent(event) ? ship.sessionEvent(event) : Effect.void,
        (event) =>
          isSessionEvent(event)
            ? applySessionEvent(event).pipe(Effect.provideContext(services))
            : Effect.void,
        lease.holder.pipe(
          Effect.map(
            Option.map((held) =>
              held.host === undefined
                ? Refused.make({ pid: held.pid })
                : Refused.make({ host: held.host, pid: held.pid })
            )
          )
        ),
        // A share that failed or overran: the ships reconcile, and so does the review each session the event names
        // works on, from the host's record.
        (event) =>
          Effect.all(
            [
              ship.gap,
              Effect.forEach(
                Option.match(decodeSessions(event), {
                  onNone: () => [],
                  onSome: ({ data }) =>
                    data.parentID === undefined
                      ? [data.sessionID]
                      : [data.sessionID, data.parentID],
                }),
                (sessionID) =>
                  Effect.gen(function* reconcileReview() {
                    const sealId =
                      (yield* sessions.boundTo(sessionID)) ??
                      (yield* sessions.active(sessionID))?.id;

                    if (sealId !== undefined) {
                      yield* bureau.reconcile(sealId);
                    }
                  }).pipe(
                    ignore("could not mark a review to reconcile", "Warn")
                  ),
                { discard: true }
              ),
            ],
            { concurrency: "unbounded", discard: true }
          )
      )
    )
  );
});

/**
 * Directorate review services on the Node platform: the one layer the plugin entry and the tests build. Each build is
 * one activation: its Mailroom fronts the activation's actors, over the Claims table the whole process shares.
 */
export const platformLayer = Layer.mergeAll(
  Records.layer,
  Worktree.layer,
  SettingsStore.layer,
  ToolCatalog.layer,
  Mailroom.layer.pipe(Layer.provideMerge(Claims.layer))
).pipe(
  Layer.provideMerge(Layer.merge(Git.layer, StateRoot.layer)),
  Layer.provideMerge(nodeLayer)
);

export type Platform = Layer.Success<typeof platformLayer>;

/** The services tool and hook bodies run with. */
type Services = Platform | Host | Sessions | ActiveSeal;

export default Plugin.define({
  // Layer.build ties the services' resources to the plugin's scope; tools and hooks receive exactly these services,
  // never the host's request context.
  effect: (ctx) =>
    Layer.build(
      Station.layer.pipe(
        Layer.provideMerge(bureauLayer),
        Layer.provideMerge(ServerLease.layer),
        Layer.provideMerge(Layer.succeed(Host, ctx)),
        Layer.provideMerge(platformLayer)
      )
    ).pipe(
      Effect.flatMap((services) =>
        register().pipe(Effect.provideContext(services))
      )
    ),
  id: "directorate",
});
