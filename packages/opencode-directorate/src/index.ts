import { Plugin } from "@opencode/plugin/effect";
import { Effect, Layer } from "effect";

import { registerAccess, registerBundled } from "#agents/agents.ts";
import { pluginPlatform } from "#composition.ts";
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
import { ignore } from "#platform/error.ts";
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
  recordClaims,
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
  autoEnabled,
  DEFAULT_AUTO,
  SettingsScopeSchema,
} from "#settings/file.ts";
import type { Settings } from "#settings/file.ts";
import {
  configureRpc,
  configureTool,
  SettingsStore,
} from "#settings/settings.ts";

const registerHost = function* registerHost(host: Plugin.Context) {
  const { command, tools } = yield* bindHostAdapter<Services>();
  const settings = yield* SettingsStore;

  const currentAuto = settings.peek(host.location.directory).pipe(
    Effect.map(({ effective }) => autoEnabled(effective)),
    Effect.orElseSucceed(() => DEFAULT_AUTO)
  );

  const { syncAuto } = yield* registerBundled(yield* currentAuto);

  const refreshAuto = (directory: string, effective: Settings) =>
    (directory === host.location.directory
      ? Effect.succeed(autoEnabled(effective))
      : currentAuto
    ).pipe(Effect.flatMap(syncAuto));

  yield* configureRpc(refreshAuto);
  const report = yield* registerReport();
  const seal = yield* reviewTools(report.abandon);

  yield* host.command.transform((editor) => {
    editor.add(command(exportCommand(host)));
    editor.add(command(reviewCommand(host, settings)));
  });

  const toolList = yield* tools((tool) => {
    readTools(tool);
    ledgerTools(tool);
    configureTool(tool, refreshAuto);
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

const register = Effect.fn("Directorate.register")(function* register() {
  const provide = yield* Effect.context<Services>().pipe(
    Effect.map((services) => Effect.provideContext(services))
  );

  const host = yield* Host;
  const lease = yield* ServerLease;
  const claims = yield* recordClaims;
  const station = yield* Station;
  const store = yield* RecordDiscovery;
  const settings = yield* SettingsStore;
  yield* registerHost(host);
  const { acquire, holder, lost } = stationLease(lease);

  yield* station.start.pipe(
    Effect.provideService(
      StationDuties,
      stationDuties(
        acquire,
        lost,
        claims.boot(
          migrateRecords().pipe(
            provide,
            Effect.andThen(
              Effect.forEach(
                SettingsScopeSchema.literals,
                (scope) =>
                  settings
                    .upgrade(scope, host.location.directory)
                    .pipe(
                      ignore(
                        `the ${scope} settings were not upgraded to profiles`,
                        "Warn"
                      )
                    ),
                { concurrency: 1, discard: true }
              )
            ),
            Effect.andThen(gcAtBoot(store).pipe(provide))
          )
        ),
        subscribeStationEvents(host),
        onSessionEvent((event) => applySessionEvent(event).pipe(provide)),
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
  Station.live.pipe(
    Layer.provideMerge(reviewLayer),
    Layer.provideMerge(ServerLease.station),
    Layer.provideMerge(PrepSessions.layer),
    Layer.provideMerge(ChangeMaps.layer),
    Layer.provideMerge(Layer.merge(HostGeneration.layer, SessionForks.layer)),
    Layer.provideMerge(Layer.succeed(Host, ctx)),
    Layer.provideMerge(pluginPlatform)
  ) satisfies Layer.Layer<
    Services | Station | ServerLease | RecordDiscovery,
    unknown
  >;

export default Plugin.define({
  effect: (ctx) =>
    Layer.build(productionLayer(ctx)).pipe(
      Effect.flatMap((services) =>
        register().pipe(Effect.provideContext(services))
      ),
      Effect.orDie
    ),
  id: "directorate",
});
