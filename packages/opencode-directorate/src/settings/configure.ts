import type { RpcHandlers } from "@opencode/plugin/effect/rpc";
import type { Tool } from "@opencode/schema/tool";
import { Effect, Match, Schema } from "effect";

import { DEFAULT_PANEL, seatRef } from "#dispatch/seat.ts";
import { LensSchema } from "#ledger/entry.ts";
import { ignore } from "#platform/error.ts";
import {
  ActivationAdmission,
  adaptHostCall,
  actorFromToolContext,
  Host,
  optional,
  str,
} from "#platform/platform.ts";
import type { DefineTool } from "#platform/platform.ts";
import {
  DEFAULT_BUDGET,
  DEFAULT_MODE,
  DEFAULT_REVIEW_SCOPE,
  ModeSchema,
  PANEL_BUDGET_FACTOR,
} from "#review/request.ts";
import { SessionRouting } from "#seal/seal.ts";
import { NO_GLOBAL_FILE, NO_PROJECT_FILE } from "#settings/configure-flow.ts";
import { nextDialog } from "#settings/desktop.ts";
import {
  describe,
  profileGuide,
  isUnset,
  SettingsFailureSchema,
  SettingsSchema,
  SettingsScopeSchema,
} from "#settings/file.ts";
import type { Settings, SettingsScope } from "#settings/file.ts";
import { DirectorateRpc } from "#settings/rpc.ts";
import { SettingsStore, SettingsUnavailable } from "#settings/store.ts";
import type { SettingsChanged } from "#settings/store.ts";

class SettingsRejected extends Schema.TaggedError<
  SettingsRejected,
  { readonly brand: unique symbol }
>()("SettingsRejected", { message: Schema.String }) {}

const failureOf = Match.type<
  SettingsChanged | SettingsRejected | SettingsUnavailable
>().pipe(
  Match.tag("SettingsChanged", () => SettingsFailureSchema.make("changed")),
  Match.tag("SettingsRejected", () => SettingsFailureSchema.make("invalid")),
  Match.tag("SettingsUnavailable", () =>
    SettingsFailureSchema.make("unavailable")
  ),
  Match.exhaustive
);

type SettingsFailure = typeof SettingsFailureSchema.Type;

const STANDBY = SettingsFailureSchema.make("unavailable");

const SettingsSummaryJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const encodeSettingsSummary = Schema.encodeEffect(SettingsSummaryJson);
const renderSettingsSummary = Schema.encodeSync(SettingsSummaryJson);

const show = (label: string, file: string, s: Settings) =>
  `${label} (${file}): ${isUnset(s) ? "not set" : `\n\`\`\`json\n${renderSettingsSummary(s)}\n\`\`\``}`;

const MAX_LISTED = 40;

const ConfigureActionSchema = Schema.Literals(["show", "write"]);

const isWrite = Schema.is(ConfigureActionSchema.pick(["write"]));

const load = (directory: string) =>
  SettingsStore.use((store) => store.load(directory));

const listHostModels = (model: Host["Service"]["model"], directory: string) =>
  adaptHostCall("Cannot list models")(model.list.bind(model), {
    location: { directory },
    types: ["chat"],
  }).pipe(
    Effect.mapError(
      ({ cause, message }) => new SettingsUnavailable({ cause, message })
    )
  );

const availableChatModels = Effect.fn("Directorate.models")(function* models(
  host: Host["Service"],
  directory: string
) {
  const out = yield* listHostModels(host.model, directory);

  return out.data
    .filter((m) => m.enabled)
    .map((m) => ({
      name: m.name,
      ref: `${m.providerID}/${m.id}`,
      variants: m.variants.map((v) => String(v.id)),
    }));
});

type OnSettingsSaved = (
  directory: string,
  effective: Settings
) => Effect.Effect<void>;

const saveSettings = (
  host: Host["Service"],
  store: SettingsStore["Service"],
  onSaved?: OnSettingsSaved
) =>
  Effect.fn("Directorate.saveSettings")(function* save(
    scope: SettingsScope,
    directory: string,
    input: Settings,
    previous?: Settings
  ) {
    const legacySeats = input.panel?.models ?? [];

    const seats = [
      ...legacySeats,
      ...Object.values(input.profiles ?? {}).flatMap((profile) =>
        profile.panel.models.filter(
          (seat) => !DEFAULT_PANEL.includes(seatRef(seat))
        )
      ),
    ];

    if (seats.length) {
      const available = yield* availableChatModels(host, directory);

      const bad = seats.flatMap((s) => {
        const m = available.find((x) => x.ref === s.model);

        if (!m) {
          return [`${s.model} is not an available chat model`];
        }

        if (
          s.variant !== undefined &&
          s.variant !== "" &&
          !m.variants.includes(s.variant)
        ) {
          return [
            `${s.model} has no thinking level "${s.variant}" (it has: ${m.variants.join(", ") || "none"})`,
          ];
        }

        return [];
      });

      if (bad.length) {
        return yield* new SettingsRejected({
          message: `Not written: ${bad.join("; ")}.`,
        });
      }
    }

    const { path, effective, removed, settings } = yield* store.write(
      scope,
      directory,
      input,
      previous
    );

    if (onSaved) {
      yield* onSaved(directory, effective);
    }

    return {
      effective: describe(effective) ?? "Directorate defaults",
      path,
      removed,
      settings,
    };
  });

const ConfigureInput = Schema.Struct({
  action: ConfigureActionSchema,
  find: optional(
    str.annotate({
      description:
        "For show: list available models whose id or name contains this text.",
    })
  ),
  scope: optional(
    SettingsScopeSchema.annotate({
      description:
        "For write: global (every repository) or project (this repository).",
    })
  ),
  settings: optional(
    SettingsSchema.annotate({
      description: "For write: the complete settings for the scope.",
    })
  ),
});

const writeSettingsFromTool = Effect.fnUntraced(function* writeSettingsFromTool(
  input: typeof ConfigureInput.Type,
  directory: string,
  onSaved?: OnSettingsSaved
) {
  if (!input.scope || !input.settings) {
    return yield* new SettingsRejected({
      message: `write needs scope and settings ({} removes the scope's file).`,
    });
  }

  const save = saveSettings(yield* Host, yield* SettingsStore, onSaved);

  const out = yield* save(input.scope, directory, input.settings).pipe(
    Effect.catchTag("SettingsRejected", (error) =>
      Effect.fail(
        new SettingsRejected({
          message: `${error.message} Look models up with action "show" and find.`,
        })
      )
    )
  );

  const stored = out.removed
    ? `Removed ${out.path}.`
    : `Wrote ${out.path}:\n\`\`\`json\n${yield* encodeSettingsSummary(out.settings)}\n\`\`\``;

  return { content: `${stored}\nEffective settings: ${out.effective}.` };
});

const showSettingsFromTool = Effect.fnUntraced(function* showSettingsFromTool(
  directory: string,
  find: string | undefined
) {
  const now = yield* load(directory);

  const lines = [
    show("Global", now.files.global ?? NO_GLOBAL_FILE, now.global),
    show("Project", now.files.project ?? NO_PROJECT_FILE, now.project),
    `Effective: ${describe(now.effective) ?? "Directorate defaults"}.`,
    `Built-in profiles: default ${DEFAULT_MODE}, scope ${DEFAULT_REVIEW_SCOPE}, panel off, with seats ${DEFAULT_PANEL.join(", ")}; budgets ${ModeSchema.literals.map((m) => DEFAULT_BUDGET[m]).join(", ")} min (${ModeSchema.literals.join(", ")}), ×${PANEL_BUDGET_FACTOR} for panels; no lenses disabled.`,
    profileGuide(now.effective),
    `Lenses: ${LensSchema.literals.join(", ")}.`,
  ];

  if (find !== undefined) {
    const q = find.toLowerCase();

    const found = (yield* availableChatModels(yield* Host, directory)).filter(
      (m) => m.ref.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)
    );

    lines.push(
      "",
      `Models matching "${find}" (thinking levels in brackets):`,
      ...found
        .slice(0, MAX_LISTED)
        .map(
          (m) => `- ${m.ref} (${m.name}) [${m.variants.join(", ") || "none"}]`
        )
    );

    if (found.length > MAX_LISTED) {
      lines.push(`… ${found.length - MAX_LISTED} more; narrow find.`);
    }

    if (!found.length) {
      lines.push("none");
    }
  }

  return { content: lines.join("\n") };
});

const executeConfigure = (onSaved?: OnSettingsSaved) =>
  function* runConfigure(input: typeof ConfigureInput.Type, c: Tool.Context) {
    if (actorFromToolContext(c).role) {
      return yield* new SettingsRejected({
        message:
          "Directorate review agents cannot modify Directorate settings.",
      });
    }

    const host = yield* Host;

    const directory =
      (yield* (yield* SessionRouting).directory(c.sessionID)) ??
      host.location.directory;

    return yield* isWrite(input.action)
      ? writeSettingsFromTool(input, directory, onSaved)
      : showSettingsFromTool(directory, input.find);
  };

export const configureTool = (
  tool: DefineTool<SessionRouting | Host | SettingsStore>,
  onSaved?: OnSettingsSaved
) => {
  tool({
    description:
      "Show or write Directorate settings (directorate.jsonc): default_profile, auto (boolean, default true; guides agents to dispatch The Directorate automatically for code reviews and risky changes), and profiles keyed by name. Each profile defines description (when agents should choose it), policy, default_scope, scopes, panel with models and budget_minutes, budget_minutes, recheck_budget_minutes and lenses.disabled. Built-ins iterate, standard and deep-audit are supplied on save. Flat fields are for legacy files only. show: both files and the effective settings; with find, also the available models and their thinking levels. write: replaces one scope's file (global: OpenCode's config directory, ~/.config/opencode/directorate.jsonc; project: <repo>/.opencode/directorate.jsonc) with settings; {} removes it. Use only when the user asks to configure The Directorate.",
    execute: executeConfigure(onSaved),
    harness: false,
    input: ConfigureInput,
    name: "directorate_configure",
  });
};

const registerSettingsRpc = (
  rpc: Host["Service"]["rpc"],
  handlers: RpcHandlers<typeof DirectorateRpc>
) =>
  adaptHostCall("registering the settings RPC")(
    (rpc.register<typeof DirectorateRpc>).bind(rpc),
    DirectorateRpc,
    handlers
  ).pipe(
    ignore(
      "settings RPC registration failed; /directorate-configure is unavailable",
      "Warn"
    )
  );

export const configureRpc = Effect.fn("Directorate.configureRpc")(
  function* configureRpc(onSaved?: OnSettingsSaved) {
    const host = yield* Host;
    const gate = yield* ActivationAdmission;
    const store = yield* SettingsStore;
    const save = saveSettings(host, store, onSaved);
    const { directory } = host.location;

    const admitted = <A, E extends Error, F>(
      method: Effect.Effect<A, E>,
      reject: (error: Error, reason: SettingsFailure) => F,
      reasonOf: (error: E) => SettingsFailure
    ) =>
      gate.admit().pipe(
        Effect.mapError((e) => reject(e, STANDBY)),
        Effect.andThen(
          method.pipe(Effect.mapError((e) => reject(e, reasonOf(e))))
        )
      );

    yield* registerSettingsRpc(host.rpc, {
      step: (input, c) =>
        admitted(
          nextDialog(input),
          (e, reason) => c.error("rejected", e.message, { reason }),
          (e) => e.reason ?? STANDBY
        ),
      settings: (_, c) =>
        admitted(
          Effect.gen(function* settings() {
            const now = yield* store.load(directory);

            return {
              effective: describe(now.effective) ?? "Directorate defaults",
              files: now.files,
              global: now.global,
              models: yield* availableChatModels(host, directory),
              project: now.project,
            };
          }),
          (e, reason) => c.error("rejected", e.message, { reason }),
          failureOf
        ),
      write: ({ previous, scope, settings }, c) =>
        admitted(
          save(scope, directory, settings, previous).pipe(
            Effect.map(({ effective, path, removed }) => ({
              effective,
              path,
              removed,
            }))
          ),
          (e, reason) => c.error("rejected", e.message, { reason }),
          failureOf
        ),
    });
  }
);
