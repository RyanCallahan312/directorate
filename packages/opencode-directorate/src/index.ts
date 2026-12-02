import { Plugin } from "@opencode/plugin/effect";
import { Effect, Layer } from "effect";

import { registerAccess, registerBundled } from "./feature/agents/agents.ts";
import {
  applySessionEvent,
  onSessionEvent,
  reconcileTouchedReviews,
  registerDispatch,
  subscribeStationEvents,
  waitTool,
} from "./feature/dispatch/dispatch.ts";
import { ledgerTools } from "./feature/ledger/ledger.ts";
import { registerReport } from "./feature/report/report.ts";
import {
  configureRpc,
  configureTool,
  SettingsStore,
} from "./feature/settings/settings.ts";
import {
  bindHostAdapter,
  gitLayer,
  Host,
  isShipShare,
  Mailroom,
  nodeLayer,
  Station,
  StationDuties,
  stationDuties,
  ToolCatalog,
  Worktree,
  writerCapabilities,
} from "./platform/platform.ts";
import {
  exportCommand,
  exportTools,
  gcAtBoot,
  RecordDiscovery,
  Records,
  ServerLease,
  StateRoot,
  stationLease,
} from "./records/records.ts";
import type { ActiveSeal } from "./records/records.ts";
import {
  readTools,
  ReviewReconciliation,
  SessionRouting,
} from "./seal/seal.ts";
import type {
  LaunchOrigins,
  ReviewDoor,
  ReviewObservation,
  SessionMarkers,
} from "./seal/seal.ts";
import {
  armedReviewLayer,
  reviewCommand,
  ReviewStartup,
  reviewTools,
  sessionPrefix,
} from "./workflow/review/review.ts";
import { reconcileNamedShip, registerShip } from "./workflow/ship/ship.ts";

const registerHost = function* registerHost(host: Plugin.Context) {
  const { command, tools } = yield* bindHostAdapter<Services>();

  yield* registerBundled();
  yield* configureRpc();
  const ship = yield* registerShip();
  const report = yield* registerReport();
  const seal = yield* reviewTools(report.autoReport, ship.sealed);

  yield* host.command.transform((editor) => {
    editor.add(command(exportCommand(host)));
    editor.add(command(reviewCommand(host)));
    editor.add(command(ship.command));
  });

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
  yield* sessionPrefix();
  yield* registerAccess();

  return { seal, ship };
};

const register = Effect.fn("Directorate.register")(function* register() {
  const host = yield* Host;
  const lease = yield* ServerLease;
  const station = yield* Station;
  const store = yield* RecordDiscovery;
  const routing = yield* SessionRouting;
  const recovery = yield* ReviewReconciliation;
  const startup = yield* ReviewStartup;
  const services = yield* Effect.context<Services>();
  const { seal, ship } = yield* registerHost(host);
  const { acquire, holder, lost } = stationLease(lease);

  yield* station.start.pipe(
    Effect.provideService(
      StationDuties,
      stationDuties(
        acquire,
        lost,
        Effect.all(
          [
            startup.bootOpen,
            ship.bootRunning,
            seal.repairPendingIntents,
            gcAtBoot(store),
          ],
          { discard: true }
        ),
        (resubscribed) =>
          resubscribed
            ? Effect.all([ship.gap, startup.gap], { discard: true })
            : startup.gap,
        subscribeStationEvents(host),
        onSessionEvent(ship.sessionEvent),
        onSessionEvent((event) =>
          applySessionEvent(event).pipe(Effect.provideContext(services))
        ),
        holder,
        (share, event) =>
          isShipShare(share)
            ? reconcileNamedShip(event, ship.reconcile)
            : reconcileTouchedReviews(event, routing, recovery)
      )
    )
  );
});

export const platformLayer = Layer.mergeAll(
  Records.layer,
  Worktree.layer,
  SettingsStore.layer,
  ToolCatalog.layer,
  Mailroom.layer.pipe(Layer.provideMerge(writerCapabilities))
).pipe(
  Layer.provideMerge(Layer.merge(gitLayer, StateRoot.layer)),
  Layer.provideMerge(nodeLayer)
);

export type Platform = Layer.Success<typeof platformLayer>;

type Services =
  | Platform
  | Host
  | ActiveSeal
  | ReviewDoor
  | LaunchOrigins
  | ReviewObservation
  | ReviewReconciliation
  | SessionRouting
  | SessionMarkers;

export default Plugin.define({
  effect: (ctx) =>
    Layer.build(
      Station.layer.pipe(
        Layer.provideMerge(armedReviewLayer),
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
