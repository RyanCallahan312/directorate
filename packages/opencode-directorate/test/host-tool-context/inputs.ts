export const witnessInputs = async () =>
  Object.fromEntries(
    await Promise.all(
      ["capture.mjs", "probe.ts"].map(
        async (file) =>
          [
            file,
            new Bun.CryptoHasher("sha256")
              .update(
                await Bun.file(new URL(file, import.meta.url)).arrayBuffer()
              )
              .digest("hex"),
          ] as const
      )
    )
  );
