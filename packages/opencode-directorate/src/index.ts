import { Plugin } from "@opencode/plugin/effect";
import { Effect, Layer } from "effect";

import { platformLayer } from "./composition.ts";
import type { Platform } from "./composition.ts";
import { registerAccess, registerBundled } from "./feature/agents/agents.ts";
import {
  applySessionEvent,
  onSessionEvent,
  registerDispatch,
  subscribeStationEvents,
  waitTool,
} from "./feature/dispatch/dispatch.ts";
import { ledgerTools } from "./feature/ledger/ledger.ts";
import { registerReport } from "./feature/report/report.ts";
import { configureRpc, configureTool } from "./feature/settings/settings.ts";
import {
  bindHostAdapter,
  Host,
  Station,
  StationDuties,
  stationDuties,
} from "./platform/platform.ts";
import {
  exportCommand,
  exportTools,
  gcAtBoot,
  RecordDiscovery,
  ServerLease,
  stationLease,
} from "./records/records.ts";
import type { ActiveSeal } from "./records/records.ts";
import { readTools } from "./seal/seal.ts";
import type {
  LaunchOrigins,
  ReviewDoor,
  ReviewObservation,
  SessionMarkers,
  SessionRouting,
} from "./seal/seal.ts";
import {
  reviewLayer,
  reviewCommand,
  reviewTools,
  sessionPrefix,
} from "./workflow/review/review.ts";

const registerHost = function* registerHost(host: Plugin.Context) {
  const { command, tools } = yield* bindHostAdapter<Services>();

  yield* registerBundled();
  yield* configureRpc();
  const report = yield* registerReport();
  const seal = yield* reviewTools(report.abandon);

  yield* host.command.transform((editor) => {
    editor.add(command(exportCommand(host)));
    editor.add(command(reviewCommand(host)));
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
};

const register = Effect.fn("Directorate.register")(function* register() {
  const host = yield* Host;
  const lease = yield* ServerLease;
  const station = yield* Station;
  const store = yield* RecordDiscovery;
  const services = yield* Effect.context<Services>();
  yield* registerHost(host);
  const { acquire, holder, lost } = stationLease(lease);

  yield* station.start.pipe(
    Effect.provideService(
      StationDuties,
      stationDuties(
        acquire,
        lost,
        gcAtBoot(store),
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
  | Platform
  | Host
  | ActiveSeal
  | ReviewDoor
  | LaunchOrigins
  | ReviewObservation
  | SessionRouting
  | SessionMarkers;

export default Plugin.define({
  effect: (ctx) =>
    Layer.build(
      Station.layer.pipe(
        Layer.provideMerge(reviewLayer),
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
