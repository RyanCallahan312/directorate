import { Plugin } from "@opencode/plugin/effect";
import type { Context } from "effect";
import { Effect, Layer } from "effect";

import { registerAccess, registerBundled } from "#agents/agents.ts";
import { platformLayer } from "#composition.ts";
import type { Platform } from "#composition.ts";
import {
  applySessionEvent,
  onSessionEvent,
  PrepSessions,
  registerDispatch,
  settleBeforeReport,
  subscribeStationEvents,
  waitTool,
} from "#dispatch/dispatch.ts";
import type { LaunchOrigins, ReviewObservation } from "#dispatch/dispatch.ts";
import { ledgerTools } from "#ledger/ledger.ts";
import {
  bindHostAdapter,
  Host,
  HostGeneration,
  SessionForks,
  Station,
  StationDuties,
  stationDuties,
} from "#platform/platform.ts";
import {
  exportCommand,
  exportTools,
  gcAtBoot,
  migrateRecords,
  RecordDiscovery,
  ServerLease,
  stationLease,
} from "#records/records.ts";
import type { ActiveSeal } from "#records/records.ts";
import { registerDirectiveRelay, registerReport } from "#report/report.ts";
import {
  reviewLayer,
  reviewCommand,
  reviewTools,
  sessionPrefix,
} from "#review/review.ts";
import type { SessionMarkers } from "#review/review.ts";
import { ChangeMaps, readTools } from "#seal/seal.ts";
import type { ReviewDoor, SessionRouting } from "#seal/seal.ts";
import {
  configureRpc,
  configureTool,
  SettingsStore,
} from "#settings/settings.ts";

const registerHost = function* registerHost(host: Plugin.Context) {
  const { command, tools } = yield* bindHostAdapter<Services>();

  yield* registerBundled();
  yield* configureRpc();
  const report = yield* registerReport();
  const seal = yield* reviewTools(report.abandon);

  const settings = yield* SettingsStore;

  yield* host.command.transform((editor) => {
    editor.add(command(exportCommand(host)));
    editor.add(command(reviewCommand(host, settings)));
  });

  const toolList = yield* tools((tool) => {
    readTools(tool);
    ledgerTools(tool);
    configureTool(tool);
    exportTools(tool);
    seal.tools(tool);
    report.reportTool(tool, settleBeforeReport);
    waitTool(tool);
  });

  yield* host.tool.transform(toolList);

  yield* registerDispatch();
  yield* registerDirectiveRelay();
  yield* sessionPrefix();
  yield* registerAccess();
};

const register = Effect.fn("Directorate.register")(function* register(
  services: Context.Context<Services>
) {
  const host = yield* Host;
  const lease = yield* ServerLease;
  const station = yield* Station;
  const store = yield* RecordDiscovery;
  yield* registerHost(host);
  const { acquire, holder, lost } = stationLease(lease);

  yield* station.start.pipe(
    Effect.provideService(
      StationDuties,
      stationDuties(
        acquire,
        lost,
        migrateRecords().pipe(
          Effect.provideContext(services),
          Effect.andThen(gcAtBoot(store))
        ),
        subscribeStationEvents(host),
        onSessionEvent((event) =>
          applySessionEvent(event).pipe(Effect.provideContext(services))
        ),
        holder
      )
    )
  );
});

type Services =
  | ChangeMaps
  | Platform
  | Host
  | HostGeneration
  | SessionForks
  | ActiveSeal
  | ReviewDoor
  | LaunchOrigins
  | ReviewObservation
  | SessionRouting
  | SessionMarkers;

const productionLayer = (ctx: Plugin.Context) =>
  Station.layer.pipe(
    Layer.provideMerge(reviewLayer),
    Layer.provideMerge(ServerLease.layer),
    Layer.provideMerge(PrepSessions.layer),
    Layer.provideMerge(ChangeMaps.layer),
    Layer.provideMerge(Layer.merge(HostGeneration.layer, SessionForks.layer)),
    Layer.provideMerge(Layer.succeed(Host, ctx)),
    Layer.provideMerge(platformLayer)
  ) satisfies Layer.Layer<
    Services | Station | ServerLease | RecordDiscovery,
    unknown,
    never
  >;

export default Plugin.define({
  effect: (ctx) =>
    Layer.build(productionLayer(ctx)).pipe(
      Effect.flatMap((services) =>
        register(services).pipe(Effect.provideContext(services))
      ),
      Effect.orDie
    ),
  id: "directorate",
});
