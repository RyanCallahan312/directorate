import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));

const StringRecordSchema = Schema.Record(Schema.String, Schema.String);

const RootManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    catalog: Schema.optionalKey(StringRecordSchema),
    devDependencies: Schema.optionalKey(StringRecordSchema),
    scripts: Schema.optionalKey(StringRecordSchema),
    workspaces: Schema.optionalKey(Schema.Array(Schema.String)),
  })
);

const PackageManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    imports: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Union([Schema.String, StringRecordSchema])
      )
    ),
    name: Schema.optionalKey(Schema.String),
    scripts: Schema.optionalKey(StringRecordSchema),
  })
);

const TurboConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    tasks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({}))),
  })
);

const SurfaceSchema = Schema.fromJsonString(
  Schema.Struct({
    commands: Schema.Array(Schema.Struct({ name: Schema.String })),
  })
);

const TsConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    compilerOptions: Schema.optionalKey(
      Schema.Struct({
        plugins: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              ignoreEffectSuggestionsInTscExitCode: Schema.optionalKey(
                Schema.Boolean
              ),
              name: Schema.String,
            })
          )
        ),
      })
    ),
  })
);

const decodeRootManifest = Schema.decodeUnknownSync(RootManifestSchema);
const decodePackageManifest = Schema.decodeUnknownSync(PackageManifestSchema);
const decodeTurboConfig = Schema.decodeUnknownSync(TurboConfigSchema);
const decodeSurface = Schema.decodeUnknownSync(SurfaceSchema);
const decodeTsConfig = Schema.decodeUnknownSync(TsConfigSchema);

const SLASH_COMMAND_DOCS = [
  "README.md",
  "packages/opencode-directorate/README.md",
  "packages/opencode-directorate/THEME.md",
] as const;

const FULL_COMMAND_DOCS = new Set([
  "packages/opencode-directorate/README.md",
  "packages/opencode-directorate/THEME.md",
]);

const SCRIPT_DOCS = [
  "README.md",
  "AGENTS.md",
  "packages/opencode-directorate/README.md",
  "packages/opencode-directorate/ARCHITECTURE.md",
  "packages/opencode-directorate/src/AGENTS.md",
  "packages/opencode-directorate/test/README.md",
] as const;

const LINK_DOCS = [
  "README.md",
  "AGENTS.md",
  "packages/opencode-directorate/README.md",
  "packages/opencode-directorate/ARCHITECTURE.md",
  "packages/opencode-directorate/THEME.md",
  "packages/opencode-directorate/src/AGENTS.md",
  "packages/opencode-directorate/test/README.md",
  "packages/opencode-directorate/test/PROPERTIES.md",
  "packages/opencode-directorate/test/host-tool-context/README.md",
] as const;

const CLIENT_COMMAND_FILES = [
  "packages/opencode-directorate/src/tui.ts",
  "packages/opencode-directorate/src/gui.ts",
] as const;

const extractClientSlashCommands = (source: string): ReadonlySet<string> =>
  new Set(
    [
      ...source.matchAll(
        /\bslash:\s*\{\s*name:\s*["'](?<name>directorate-[a-z0-9-]+)["']\s*\}/gu
      ),
    ].flatMap((match) =>
      match.groups?.["name"] === undefined ? [] : [match.groups["name"]]
    )
  );

const collectAuthoritativeCommands = (repoRoot: string) => {
  const issues: string[] = [];

  const surfacePath = path.join(
    repoRoot,
    "packages/opencode-directorate/test/stored/surface.json"
  );

  if (!existsSync(surfacePath)) {
    return {
      authoritative: new Set<string>(),
      issues: [`missing command surface fixture: ${surfacePath}`],
    };
  }

  const surface = decodeSurface(readFileSync(surfacePath, "utf-8"));
  const authoritative = new Set(surface.commands.map((cmd) => cmd.name));
  const clientSets: ReadonlySet<string>[] = [];

  for (const relFile of CLIENT_COMMAND_FILES) {
    const full = path.join(repoRoot, relFile);

    if (!existsSync(full)) {
      issues.push(`missing client command source: ${relFile}`);
      continue;
    }

    const found = extractClientSlashCommands(readFileSync(full, "utf-8"));
    clientSets.push(found);

    for (const cmd of found) {
      authoritative.add(cmd);
    }
  }

  const [tuiCommands, guiCommands] = clientSets;

  if (
    tuiCommands !== undefined &&
    guiCommands !== undefined &&
    (tuiCommands.size !== guiCommands.size ||
      [...tuiCommands].some((cmd) => !guiCommands.has(cmd)))
  ) {
    issues.push(
      `client slash commands diverge between tui.ts (${[...tuiCommands].toSorted().join(", ")}) and gui.ts (${[...guiCommands].toSorted().join(", ")})`
    );
  }

  return { authoritative, issues };
};

export const verifySlashCommands = (repoRoot: string): readonly string[] => {
  const { authoritative, issues } = collectAuthoritativeCommands(repoRoot);

  if (authoritative.size === 0 && issues.length > 0) {
    return issues;
  }

  const activeList = [...authoritative].toSorted().join(", ");

  for (const relDoc of SLASH_COMMAND_DOCS) {
    const full = path.join(repoRoot, relDoc);

    if (!existsSync(full)) {
      issues.push(`missing documented command file: ${relDoc}`);
      continue;
    }

    const lines = readFileSync(full, "utf-8").split("\n");
    const mentioned = new Set<string>();

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";

      for (const match of line.matchAll(
        /(?<![A-Za-z0-9_.-])\/(?<cmd>directorate-[a-z0-9-]+)/gu
      )) {
        const cmd = match.groups?.["cmd"];

        if (cmd === undefined) {
          continue;
        }

        mentioned.add(cmd);

        if (!authoritative.has(cmd)) {
          issues.push(
            `${relDoc}:${index + 1} advertises unknown or retired slash command "/${cmd}" (active: ${activeList})`
          );
        }
      }
    }

    if (FULL_COMMAND_DOCS.has(relDoc)) {
      for (const expected of authoritative) {
        if (!mentioned.has(expected)) {
          issues.push(
            `${relDoc} is missing active slash command "/${expected}"`
          );
        }
      }
    }
  }

  return issues;
};

interface WorkspacePackage {
  readonly dir: string;
  readonly name: string;
  readonly scripts: ReadonlySet<string>;
}

const discoverWorkspaces = (
  repoRoot: string,
  patterns: readonly string[]
): readonly WorkspacePackage[] =>
  patterns.flatMap((pattern) => {
    const manifests = new Bun.Glob(`${pattern}/package.json`).scanSync({
      absolute: true,
      cwd: repoRoot,
    });

    return [...manifests].map((file) => {
      const dir = path.dirname(file);
      const manifest = decodePackageManifest(readFileSync(file, "utf-8"));

      return {
        dir,
        name: manifest.name ?? path.basename(dir),
        scripts: new Set(Object.keys(manifest.scripts ?? {})),
      };
    });
  });

const extractTurboRunTasks = (command: string): readonly string[] => {
  const tasks: string[] = [];

  for (const segment of command.split(/&&|\|\||;/u)) {
    const tokens = segment.trim().split(/\s+/u);

    if (tokens[0] !== "turbo" || tokens[1] !== "run") {
      continue;
    }

    for (const token of tokens.slice(2)) {
      if (token !== "" && !token.startsWith("-")) {
        tasks.push(token);
      }
    }
  }

  return tasks;
};

const verifyTurboTasks = (
  rootScripts: ReadonlyMap<string, string>,
  turboTasks: ReadonlySet<string>,
  workspaces: readonly WorkspacePackage[]
): readonly string[] => {
  const issues: string[] = [];

  const workspaceHasScript = (task: string) =>
    workspaces.some((workspace) => workspace.scripts.has(task));

  for (const [scriptName, command] of rootScripts) {
    for (const task of extractTurboRunTasks(command)) {
      if (task.startsWith("//#")) {
        const rootTarget = task.slice(3);

        if (!rootScripts.has(rootTarget)) {
          issues.push(
            `root script "${scriptName}" invokes Turbo root task "${task}", but root script "${rootTarget}" does not exist`
          );
        }
      } else if (
        !workspaceHasScript(task) &&
        !(turboTasks.has(`//#${task}`) && rootScripts.has(task))
      ) {
        issues.push(
          `root script "${scriptName}" forwards Turbo task "${task}", which no workspace implements`
        );
      }
    }
  }

  for (const taskKey of turboTasks) {
    if (taskKey.startsWith("//#")) {
      const rootTarget = taskKey.slice(3);

      if (!rootScripts.has(rootTarget)) {
        issues.push(
          `turbo.json defines root task "${taskKey}", but root package.json has no "${rootTarget}" script`
        );
      }
    } else if (taskKey.includes("#")) {
      const [pkgName, scriptName] = taskKey.split("#", 2);
      const workspace = workspaces.find((entry) => entry.name === pkgName);

      if (
        workspace === undefined ||
        scriptName === undefined ||
        !workspace.scripts.has(scriptName)
      ) {
        issues.push(
          `turbo.json defines package task "${taskKey}", which does not resolve to an existing workspace script`
        );
      }
    } else if (!workspaceHasScript(taskKey)) {
      issues.push(
        `turbo.json defines task "${taskKey}", which no workspace implements`
      );
    }
  }

  return issues;
};

const resolveScriptOwner = (
  repoRoot: string,
  docPath: string,
  cwdArg: string | undefined,
  rootScripts: ReadonlyMap<string, string>,
  workspaces: readonly WorkspacePackage[]
): ReadonlySet<string> | undefined => {
  if (cwdArg !== undefined) {
    const resolved = path.resolve(
      cwdArg.startsWith("..") ? path.dirname(docPath) : repoRoot,
      cwdArg
    );

    const workspace = workspaces.find((entry) => entry.dir === resolved);

    if (workspace !== undefined) {
      return workspace.scripts;
    }

    if (resolved === path.resolve(repoRoot)) {
      return new Set(rootScripts.keys());
    }

    return undefined;
  }

  const workspace = workspaces.find((entry) =>
    docPath.startsWith(`${entry.dir}${path.sep}`)
  );

  const combined = new Set(rootScripts.keys());

  if (workspace !== undefined) {
    for (const script of workspace.scripts) {
      combined.add(script);
    }
  }

  return combined;
};

const hasInstalledBinary = (repoRoot: string, name: string) =>
  existsSync(path.join(repoRoot, "node_modules/.bin", name)) ||
  existsSync(path.join(repoRoot, "node_modules/.bin", `${name}.exe`)) ||
  existsSync(path.join(repoRoot, "node_modules/.bin", `${name}.cmd`));

export const verifyDocumentedScripts = (
  repoRoot: string
): readonly string[] => {
  const rootManifestPath = path.join(repoRoot, "package.json");

  if (!existsSync(rootManifestPath)) {
    return ["missing root package.json"];
  }

  const rootManifest = decodeRootManifest(
    readFileSync(rootManifestPath, "utf-8")
  );

  const rootScripts = new Map(Object.entries(rootManifest.scripts ?? {}));

  const workspaces = discoverWorkspaces(
    repoRoot,
    rootManifest.workspaces ?? []
  );

  const turboPath = path.join(repoRoot, "turbo.json");

  const turboTasks = existsSync(turboPath)
    ? new Set(
        Object.keys(
          decodeTurboConfig(readFileSync(turboPath, "utf-8")).tasks ?? {}
        )
      )
    : new Set<string>();

  const issues: string[] = [
    ...verifyTurboTasks(rootScripts, turboTasks, workspaces),
  ];

  for (const relDoc of SCRIPT_DOCS) {
    const full = path.join(repoRoot, relDoc);

    if (!existsSync(full)) {
      continue;
    }

    const lines = readFileSync(full, "utf-8").split("\n");

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";

      for (const match of line.matchAll(
        /\bbun\s+run\s+(?:--cwd\s+(?<cwd>[^\s`"')]+)\s+)?(?<script>[A-Za-z0-9][A-Za-z0-9:_-]*)/gu
      )) {
        const script = match.groups?.["script"];
        const cwdArg = match.groups?.["cwd"];

        if (script === undefined) {
          continue;
        }

        const allowedScripts = resolveScriptOwner(
          repoRoot,
          full,
          cwdArg,
          rootScripts,
          workspaces
        );

        if (allowedScripts === undefined) {
          issues.push(
            `${relDoc}:${index + 1} documents "bun run --cwd ${cwdArg} ${script}", but directory "${cwdArg}" has no workspace package`
          );
          continue;
        }

        const isKnownBinary =
          cwdArg === undefined && hasInstalledBinary(repoRoot, script);

        if (!allowedScripts.has(script) && !isKnownBinary) {
          issues.push(
            `${relDoc}:${index + 1} documents unknown script "${match[0]}"`
          );
        }
      }
    }
  }

  return issues;
};

const fencePattern = /^\s{0,3}(?<marker>`{3,}|~{3,})/u;
const headingPattern = /^\s{0,3}#{1,6}\s+(?<text>.+?)\s*#*\s*$/u;
const linkPattern = /(?<!!)\[[^\]]+\]\((?<target>[^)\s]+)\)/gu;

const slugHeading = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/<[^>]+>/gu, "")
    .replaceAll(/[`*_~]/gu, "")
    .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
    .replaceAll(/\s+/gu, "-");

const updateFence = (line: string, active: string | undefined) => {
  const marker = fencePattern.exec(line)?.groups?.["marker"];

  if (marker === undefined) {
    return { active, isFence: false };
  }

  if (active === undefined) {
    return { active: marker, isFence: true };
  }

  if (marker.startsWith(active)) {
    return { active: undefined, isFence: true };
  }

  return { active, isFence: false };
};

const markdownAnchors = (filePath: string): ReadonlySet<string> => {
  const anchors = new Set<string>();
  const duplicates = new Map<string, number>();
  let fenceMarker: string | undefined;

  for (const line of readFileSync(filePath, "utf-8").split("\n")) {
    const fence = updateFence(line, fenceMarker);
    fenceMarker = fence.active;

    if (fence.isFence || fenceMarker !== undefined) {
      continue;
    }

    const heading = headingPattern.exec(line)?.groups?.["text"];

    if (heading === undefined) {
      continue;
    }

    const base = slugHeading(heading);
    const count = duplicates.get(base) ?? 0;
    duplicates.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }

  return anchors;
};

const checkLinkTarget = (
  repoRoot: string,
  filePath: string,
  relDoc: string,
  lineNumber: number,
  rawTarget: string,
  anchorCache: Map<string, ReadonlySet<string>>
): string | undefined => {
  if (rawTarget === "" || /^[a-z]+:/iu.test(rawTarget)) {
    return undefined;
  }

  const [targetPath = "", encodedFragment] = rawTarget.split("#", 2);
  const resolved = path.resolve(path.dirname(filePath), targetPath || filePath);
  const relativeToRoot = path.relative(repoRoot, resolved);

  if (
    path.isAbsolute(relativeToRoot) ||
    relativeToRoot === ".." ||
    relativeToRoot.startsWith(`..${path.sep}`)
  ) {
    return `${relDoc}:${lineNumber} link "${rawTarget}" escapes repository root`;
  }

  if (!existsSync(resolved)) {
    return `${relDoc}:${lineNumber} broken relative link "${rawTarget}"`;
  }

  if (encodedFragment !== undefined && path.extname(resolved) === ".md") {
    const fragment = decodeURIComponent(encodedFragment).toLowerCase();
    let anchors = anchorCache.get(resolved);

    if (anchors === undefined) {
      anchors = markdownAnchors(resolved);
      anchorCache.set(resolved, anchors);
    }

    if (!anchors.has(fragment)) {
      return `${relDoc}:${lineNumber} broken heading anchor "${rawTarget}"`;
    }
  }

  return undefined;
};

export const verifyMarkdownLinks = (repoRoot: string): readonly string[] => {
  const issues: string[] = [];
  const anchorCache = new Map<string, ReadonlySet<string>>();

  for (const relDoc of LINK_DOCS) {
    const full = path.join(repoRoot, relDoc);

    if (!existsSync(full)) {
      continue;
    }

    const lines = readFileSync(full, "utf-8").split("\n");
    let fenceMarker: string | undefined;

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const fence = updateFence(line, fenceMarker);
      fenceMarker = fence.active;

      if (fence.isFence || fenceMarker !== undefined) {
        continue;
      }

      const prose = line.replaceAll(/`[^`]*`/gu, "");

      for (const match of prose.matchAll(linkPattern)) {
        const rawTarget = match.groups?.["target"];

        if (rawTarget === undefined) {
          continue;
        }

        const issue = checkLinkTarget(
          repoRoot,
          full,
          relDoc,
          index + 1,
          rawTarget,
          anchorCache
        );

        if (issue !== undefined) {
          issues.push(issue);
        }
      }
    }
  }

  return issues;
};

const checkHashImportPolicy = (
  skillText: string,
  srcAgentsText: string,
  pkgManifest: typeof PackageManifestSchema.Type
): readonly string[] => {
  const packageUsesHashImports =
    pkgManifest.imports !== undefined && "#*" in pkgManifest.imports;

  const srcAgentsMandatesHashImports = /package-private `#` paths/u.test(
    srcAgentsText
  );

  if (!packageUsesHashImports || !srcAgentsMandatesHashImports) {
    return [];
  }

  const issues: string[] = [];

  if (/\bDo not introduce\s+`#`\s+aliases\b/iu.test(skillText)) {
    issues.push(
      ".agents/skills/effect-ts/SKILL.md unconditionally forbids `#` aliases, contradicting packages/opencode-directorate/src/AGENTS.md and package.json imports"
    );
  }

  if (!/`package\.json`.*`#`|`#`.*`package\.json`/su.test(skillText)) {
    issues.push(
      ".agents/skills/effect-ts/SKILL.md must scope `#` import guidance to package.json imports conventions"
    );
  }

  return issues;
};

const checkSuggestionExitPolicy = (
  skillText: string,
  baseTsConfig: typeof TsConfigSchema.Type
): readonly string[] => {
  const effectPlugin = baseTsConfig.compilerOptions?.plugins?.find(
    (plugin) => plugin.name === "@effect/language-service"
  );

  if (effectPlugin?.ignoreEffectSuggestionsInTscExitCode !== false) {
    return ["tsconfig.base.json must fail on Effect suggestions"];
  }

  const issues: string[] = [];

  if (/\(suggestions exit `?0`?\)/iu.test(skillText)) {
    issues.push(
      ".agents/skills/effect-ts/SKILL.md claims Effect LS suggestions exit 0 unconditionally, contradicting ignoreEffectSuggestionsInTscExitCode: false"
    );
  }

  if (!skillText.includes("ignoreEffectSuggestionsInTscExitCode: false")) {
    issues.push(
      ".agents/skills/effect-ts/SKILL.md must document that ignoreEffectSuggestionsInTscExitCode: false makes Effect LS suggestions fail tsrs"
    );
  }

  return issues;
};

const checkCatalogVersionPolicy = (
  skillText: string,
  rootManifest: typeof RootManifestSchema.Type
): readonly string[] => {
  const catalogEffect = rootManifest.catalog?.["effect"];

  if (catalogEffect === undefined) {
    return [];
  }

  const issues: string[] = [];

  const exactTarget = /This skill targets `effect@(?<ver>[^`]+)`\./u.exec(
    skillText
  )?.groups?.["ver"];

  if (exactTarget !== undefined && exactTarget !== catalogEffect) {
    issues.push(
      `.agents/skills/effect-ts/SKILL.md targets effect@${exactTarget}, contradicting root package.json catalog effect@${catalogEffect}`
    );
  }

  if (!skillText.includes(`effect@${catalogEffect}`)) {
    issues.push(
      `.agents/skills/effect-ts/SKILL.md does not note the workspace catalog version effect@${catalogEffect}`
    );
  }

  return issues;
};

const installedVersionDoc =
  ".agents/skills/effect-ts/references/installed-version.md";

const checkToolchainPolicy = (
  installedVersionText: string,
  rootManifest: typeof RootManifestSchema.Type
): readonly string[] => {
  const pinned = rootManifest.devDependencies?.["@effect/tsgo"];

  if (pinned === undefined || pinned === "") {
    return ["root package.json devDependencies must pin @effect/tsgo"];
  }

  const toolchain = /^- Toolchain:.*$/mu.exec(installedVersionText)?.[0] ?? "";
  const compiler = rootManifest.catalog?.["tsrs"];
  const issues: string[] = [];

  if (
    !(compiler !== undefined && compiler !== "") ||
    !toolchain.includes(`\`tsrs@${compiler}\``)
  ) {
    issues.push(
      `${installedVersionDoc} must document the catalog tsrs version on its Toolchain line`
    );
  }

  if (!toolchain.includes("`tsrs-lint`")) {
    issues.push(
      `${installedVersionDoc} must name tsrs-lint on its Toolchain line`
    );
  }

  const documented =
    /^- Toolchain:[^\r\n]*`@effect\/tsgo@(?<version>[^`\r\n]+)`/mu.exec(
      installedVersionText
    )?.groups?.["version"];

  return documented === pinned
    ? issues
    : [
        ...issues,
        `${installedVersionDoc} must document \`@effect/tsgo@${pinned}\` on its Toolchain line to match root package.json`,
      ];
};

export const verifySkillPolicyConsistency = (
  repoRoot: string
): readonly string[] => {
  const skillPath = path.join(repoRoot, ".agents/skills/effect-ts/SKILL.md");

  const srcAgentsPath = path.join(
    repoRoot,
    "packages/opencode-directorate/src/AGENTS.md"
  );

  const pkgManifestPath = path.join(
    repoRoot,
    "packages/opencode-directorate/package.json"
  );

  const rootManifestPath = path.join(repoRoot, "package.json");
  const installedVersionPath = path.join(repoRoot, installedVersionDoc);

  const baseTsConfigPath = path.join(repoRoot, "tsconfig.base.json");

  const missing = [
    skillPath,
    srcAgentsPath,
    pkgManifestPath,
    rootManifestPath,
    baseTsConfigPath,
    installedVersionPath,
  ].flatMap((required) =>
    existsSync(required)
      ? []
      : [
          `missing policy file: ${path.relative(repoRoot, required).replaceAll(path.sep, "/")}`,
        ]
  );

  if (missing.length > 0) {
    return missing;
  }

  const skillText = readFileSync(skillPath, "utf-8");
  const srcAgentsText = readFileSync(srcAgentsPath, "utf-8");

  const pkgManifest = decodePackageManifest(
    readFileSync(pkgManifestPath, "utf-8")
  );

  const rootManifest = decodeRootManifest(
    readFileSync(rootManifestPath, "utf-8")
  );

  const baseTsConfig = decodeTsConfig(readFileSync(baseTsConfigPath, "utf-8"));

  return [
    ...checkHashImportPolicy(skillText, srcAgentsText, pkgManifest),
    ...checkSuggestionExitPolicy(skillText, baseTsConfig),
    ...checkCatalogVersionPolicy(skillText, rootManifest),
    ...checkToolchainPolicy(
      readFileSync(installedVersionPath, "utf-8"),
      rootManifest
    ),
  ];
};

export const verifyReleaseDocs = (repoRoot: string): readonly string[] => {
  const readme = readFileSync(path.join(repoRoot, "README.md"), "utf-8");

  const manifest = decodeRootManifest(
    readFileSync(path.join(repoRoot, "package.json"), "utf-8")
  );

  const issues: string[] = [];

  if (
    manifest.scripts?.["prepare:release"] !== "bun tools/prepare-release.ts"
  ) {
    issues.push("prepare:release must invoke tools/prepare-release.ts");
  }

  if (!/^bun run prepare:release$/mu.test(readme)) {
    issues.push(
      "README.md must document the prepare:release qualification command"
    );
  }

  if (!/^bun run prepare:release --publish "\$RECEIPT"$/mu.test(readme)) {
    issues.push(
      "README.md must document publication from the verified release receipt"
    );
  }

  if (/^\s*(?:npm|bun(?:\s+pm)?)\s+publish\b/mu.test(readme)) {
    issues.push(
      "README.md must route publication through the verified release receipt"
    );
  }

  return issues;
};

export const verifyDocContracts = (
  repoRoot = defaultRoot
): readonly string[] => [
  ...verifySlashCommands(repoRoot),
  ...verifyDocumentedScripts(repoRoot),
  ...verifyMarkdownLinks(repoRoot),
  ...verifySkillPolicyConsistency(repoRoot),
  ...verifyReleaseDocs(repoRoot),
];

if (import.meta.main) {
  const issues = verifyDocContracts(defaultRoot);

  if (issues.length > 0) {
    console.error(
      `doc-contract: ${issues.length} violation(s)\n- ${issues.join("\n- ")}`
    );
    process.exitCode = 1;
  } else {
    console.log("doc-contract: all documentation contracts verified");
  }
}
