import { Agent, Skill } from "@opencode/plugin/effect";
import { Predicate, Effect, FileSystem, Path, Ref, Schema } from "effect";
import { Yaml } from "effect/encoding";

import { AgentIdSchema, Liaison } from "#agents/agent.ts";
import { ignore } from "#platform/error.ts";
import { adaptHostCall, Host } from "#platform/platform.ts";

const AgentFrontmatterSchema = Schema.Struct({
  color: Agent.Info.fields.color,
  description: Agent.Info.fields.description,
  hidden: Schema.optionalKey(Schema.Boolean),
  mode: Agent.Info.fields.mode,
  permissions: Agent.Info.fields.permissions,
  steps: Agent.Info.fields.steps,
});

const SkillFrontmatterSchema = Schema.Struct({
  description: Schema.String,
  metadata: Schema.Struct({ "opencode/autoinvoke": Schema.Boolean }),
  name: Skill.Name,
});

export class BundledFileInvalid extends Schema.TaggedError<
  BundledFileInvalid,
  { readonly brand: unique symbol }
>()("BundledFileInvalid", { cause: Schema.Defect(), path: Schema.String }) {
  override get message() {
    const reason = Predicate.isError(this.cause)
      ? this.cause.message
      : String(this.cause);

    return `Invalid bundled file ${this.path}: ${reason}`;
  }
}

const invalid = (path: string) => (cause: unknown) =>
  new BundledFileInvalid({ cause, path });

export const parseMarkdown = Effect.fnUntraced(function* parseMarkdown(
  path: string,
  text: string
) {
  const match = /^---\r?\n(?<yaml>[\s\S]*?)\r?\n---\r?\n/u.exec(text);
  const yaml = match?.groups?.["yaml"];

  if (!match || yaml === undefined) {
    return yield* invalid(path)("missing YAML frontmatter");
  }

  const data = yield* Effect.try({
    catch: invalid(path),
    try: () => Yaml.parse(yaml),
  });

  return { content: text.slice(match[0].length).trim(), data, path };
});

const readMarkdown = Effect.fn("Directorate.readMarkdown")(
  function* readMarkdown(url: URL) {
    const paths = yield* Path.Path;

    const path = yield* paths
      .fromFileUrl(url)
      .pipe(Effect.mapError(invalid(url.href)));

    const fs = yield* FileSystem.FileSystem;

    const text = yield* fs
      .readFileString(path)
      .pipe(Effect.mapError(invalid(path)));

    return yield* parseMarkdown(path, text);
  }
);

const loadAgent = Effect.fnUntraced(function* loadAgent(
  id: typeof AgentIdSchema.Type
) {
  const { data, content, path } = yield* readMarkdown(
    new URL(`../../agents/${id}.md`, import.meta.url)
  );

  const fields = yield* Schema.decodeUnknownEffect(AgentFrontmatterSchema)(
    data
  ).pipe(Effect.mapError(invalid(path)));

  return { fields, id, system: content };
});

const loadLenses = Effect.fnUntraced(function* loadLenses() {
  const skill = yield* readMarkdown(
    new URL("../../skills/directorate-lenses/SKILL.md", import.meta.url)
  );

  const { name, description, metadata } = yield* Schema.decodeUnknownEffect(
    SkillFrontmatterSchema
  )(skill.data).pipe(Effect.mapError(invalid(skill.path)));

  return { description, metadata, name, skill };
});

const MANUAL_LIAISON_DESCRIPTION = [
  "Lead code reviewer for The Directorate (Liaison). Runs an evidence-gated,",
  "adversarially verified review (single-model or multi-model panel) and returns",
  "a Directive. Use only when the user explicitly asks for a Directorate review",
  "or runs /directorate-review. Read-only; reports in the conversation.",
  "Pass the user's request, target and focus (plus any explicit profile or panel",
  "choice; otherwise the Liaison matches the request to the configured profile",
  "descriptions). Keep files unchanged while waiting.",
  "Relay the Directive verbatim, starting with its verdict and status lines.",
  "Never call a partial or stale Directive clean. Send answers and re-checks",
  "after fixes to the same sessionID, or give a new Liaison the prior seal ID",
  "for a re-check. Do not use for editing code or non-review tasks.",
  "",
].join("\n");

const descriptionFor = (
  id: typeof AgentIdSchema.Type,
  description: Agent.Info["description"],
  guided: boolean
) => (!guided && Liaison.is(id) ? MANUAL_LIAISON_DESCRIPTION : description);

const offersAgentReload = Schema.is(
  Schema.Struct({ reload: Schema.declare(Predicate.isFunction) })
);

const installAgentsIfMissing = (
  host: Host["Service"],
  agents: readonly Effect.Success<ReturnType<typeof loadAgent>>[],
  guidance: Ref.Ref<boolean>
) =>
  host.agent.transform((editor) => {
    const guided = Ref.getUnsafe(guidance);

    for (const { id, fields, system } of agents) {
      if (!editor.get(id)) {
        editor.update(id, (agent) => {
          Object.assign(agent, fields, {
            description: descriptionFor(id, fields.description, guided),
            permissions: fields.permissions.map((rule) => ({ ...rule })),
            system,
          });
        });
      }
    }
  });

const installLensesIfMissing = (
  host: Host["Service"],
  skillID: Skill.ID,
  {
    description,
    metadata,
    name,
    skill,
  }: Effect.Success<ReturnType<typeof loadLenses>>
) =>
  host.skill.transform((editor) => {
    if (!editor.get(skillID)) {
      editor.add(
        Skill.Info.make({
          autoinvoke: metadata["opencode/autoinvoke"],
          content: skill.content,
          description,
          id: skillID,
          name,
          path: Skill.Info.fields.path.make(skill.path),
        })
      );
    }
  });

export const registerBundled = Effect.fn("Directorate.registerBundled")(
  function* registerBundled(initialAuto?: boolean) {
    const host = yield* Host;

    const agents = yield* Effect.forEach(
      [...AgentIdSchema.literals],
      loadAgent,
      { concurrency: 1 }
    ).pipe(Effect.orDie);

    const lenses = yield* loadLenses().pipe(Effect.orDie);
    const skillID = Skill.ID.make("directorate-lenses");
    const auto = yield* Ref.make(initialAuto ?? true);

    yield* installAgentsIfMissing(host, agents, auto);
    yield* installLensesIfMissing(host, skillID, lenses);

    const syncAuto = Effect.fn("Directorate.syncAuto")(function* syncAuto(
      enabled: boolean
    ) {
      const previous = yield* Ref.getAndSet(auto, enabled);

      if (previous === enabled || !offersAgentReload(host.agent)) {
        return;
      }

      yield* adaptHostCall("reloading agents")(
        host.agent.reload.bind(host.agent)
      ).pipe(
        ignore(
          "could not reload agents after changing auto; restart or /reload OpenCode to apply",
          "Warn"
        )
      );
    });

    return { syncAuto };
  }
);
