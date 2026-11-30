import { Schema } from "effect";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Row = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      op: Schema.Literal("hello"),
      pid: Schema.Int.check(Schema.isGreaterThan(0)),
      version: Schema.Literal(1),
    }),
    Schema.Struct({
      op: Schema.Literal("result"),
      scriptHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      seq: Count,
      trace: Schema.Json,
    }),
    Schema.Struct({ count: Count, op: Schema.Literal("done") }),
  ])
);

const decodeRow = Schema.decodeUnknownSync(Row, { onExcessProperty: "error" });

type ResultRow = Extract<Schema.Schema.Type<typeof Row>, { op: "result" }>;

/** Feed only LF-terminated rows. Success requires the footer as well as a clean child exit. */
export const receiveBatch = (pid: number, hashes: readonly string[]) => {
  let phase: "hello" | "results" | "closed" = "hello";
  let completed = 0;

  return {
    finish() {
      if (phase !== "closed") {
        throw new Error(
          `Oracle child did not finish: ${completed}/${hashes.length} results`
        );
      }
    },
    receive(line: string): ResultRow | undefined {
      const row = decodeRow(line);

      switch (row.op) {
        case "hello": {
          if (phase !== "hello" || row.pid !== pid) {
            throw new Error("Unexpected oracle child hello");
          }

          phase = "results";

          return undefined;
        }

        case "result": {
          if (
            phase !== "results" ||
            row.seq !== completed ||
            row.scriptHash !== hashes[completed]
          ) {
            throw new Error(
              `Unexpected oracle child result at sequence ${row.seq}; expected ${completed}`
            );
          }

          completed += 1;

          return row;
        }

        case "done": {
          if (
            phase !== "results" ||
            row.count !== completed ||
            completed !== hashes.length
          ) {
            throw new Error(
              `Unexpected oracle child footer: ${row.count}, received ${completed}/${hashes.length}`
            );
          }

          phase = "closed";

          return undefined;
        }

        default: {
          return row satisfies never;
        }
      }
    },
  };
};

// Unlike readline, a partial final frame is not accepted as a complete row.
export const oracleLines = async function* oracleLines(
  chunks: AsyncIterable<string>
) {
  const maxLine = 16 * 1024 * 1024;

  let pending = "";

  for await (const chunk of chunks) {
    pending += chunk;

    let end = pending.indexOf("\n");

    while (end !== -1) {
      if (end > maxLine) {
        throw new Error("Oracle JSONL frame exceeds 16 MiB");
      }

      yield pending.slice(0, end);
      pending = pending.slice(end + 1);
      end = pending.indexOf("\n");
    }

    if (pending.length > maxLine) {
      throw new Error("Oracle JSONL frame exceeds 16 MiB");
    }
  }

  if (pending !== "") {
    throw new Error("Unterminated oracle JSONL frame");
  }
};
