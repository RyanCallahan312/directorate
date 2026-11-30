import type { Citation } from "./ownership-rules.ts";

export const isModule = (file: string) => /\.[cm]?[jt]sx?$/u.test(file);

export const requireTracked = (
  files: ReadonlySet<string>,
  file: string,
  from: string
) => {
  if (!files.has(file)) {
    throw new Error(
      `${from}: ${file} is not tracked. Stage it or update the reference.`
    );
  }

  return file;
};

// Legacy fields can pack several path/range citations; move-proof fields carry one anchor each.
const RANGED =
  /(?<file>[^\s#@"]+)#L(?<start>\d+)-L(?<end>\d+)@(?:"(?<quoted>[^"]+)"|(?<bare>[^\s"]+))/gu;

const rangedCitations = (
  field: string,
  chart: string,
  folder: string,
  files: ReadonlySet<string>,
  read: (file: string) => string
) => {
  if (field.replaceAll(RANGED, "").trim()) {
    throw new Error(`${chart}: malformed ranged citation: ${field}`);
  }

  return [...field.matchAll(RANGED)].map(({ groups }) => {
    const file = requireTracked(files, `${folder}${groups?.file}`, chart);
    const anchor = groups?.quoted ?? groups?.bare ?? "";
    const start = Number(groups?.start);
    const end = Number(groups?.end);
    const lines = read(file).replace(/\n$/u, "").split("\n");

    if (
      start < 1 ||
      end < start ||
      end > lines.length ||
      !lines.slice(start - 1, end).some((line) => line.includes(anchor))
    ) {
      throw new Error(
        `${chart}: ${file}#L${start}-L${end} does not contain ${JSON.stringify(anchor)}. Update the citation.`
      );
    }

    return { anchor, file };
  });
};

const anchorCitation = (
  field: string,
  chart: string,
  modules: readonly string[],
  read: (file: string) => string
) => {
  const anchor = field.trim().replace(/^"(?<anchor>.*)"$/u, "$1");

  if (!anchor) {
    throw new Error(`${chart}: empty citation anchor.`);
  }

  const matches = modules.flatMap((file) =>
    read(file)
      .split("\n")
      .flatMap((line, index) =>
        line.includes(anchor) ? [{ file, line: index + 1 }] : []
      )
  );

  const [match] = matches;

  if (match === undefined || matches.length !== 1) {
    throw new Error(
      `${chart}: anchor ${JSON.stringify(anchor)} must name exactly one line. Found ${matches.map(({ file, line }) => `${file}:${line}`).join(", ") || "none"}.`
    );
  }

  return { anchor, file: match.file };
};

export const citationsFor = (
  kind: "Source" | "Tests",
  chart: string,
  files: ReadonlySet<string>,
  read: (file: string) => string
): Citation[] => {
  const folder = kind === "Source" ? "src/" : "test/";

  const modules = [...files].filter(
    (file) => file.startsWith(folder) && isModule(file)
  );

  const fields = [
    ...read(chart).matchAll(
      new RegExp(`^[ \\t]*%% ${kind}:[ \\t]*(?<value>.+)$`, "gmu")
    ),
  ];

  if (fields.length === 0) {
    throw new Error(`${chart}: add a %% ${kind}: citation.`);
  }

  const citations = fields.flatMap(({ groups }) => {
    const field = groups?.value ?? "";

    return field.includes("#L")
      ? rangedCitations(field, chart, folder, files, read)
      : [anchorCitation(field, chart, modules, read)];
  });

  return [
    ...new Map(
      citations.map((citation) => [
        JSON.stringify([citation.file, citation.anchor]),
        citation,
      ])
    ).values(),
  ];
};
