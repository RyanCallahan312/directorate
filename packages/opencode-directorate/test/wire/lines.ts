import { Stream } from "effect";

export const readLines = (input: ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({
    evaluate: () => input,
    onError: (cause) => new Error("Failed to read wire stream", { cause }),
  }).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.withSpan("Directorate.wire.readLines"),
    Stream.toAsyncIterable
  );
