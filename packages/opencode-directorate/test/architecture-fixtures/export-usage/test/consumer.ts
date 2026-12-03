import * as Namespace from "../src/namespace.ts";
import type * as Typed from "../src/typed.ts";
import { testOnly } from "../src/values.ts";

const loadTyped = (copy: string): Promise<typeof Typed> =>
  import(`../src/typed.ts?copy=${copy}`);

export const consume = async (copy: string) => {
  const { copied }: { copied: string } = await import(
    `../src/copy.ts?copy=${copy}`
  );

  const typed = await loadTyped(copy);
  const { destructured } = await loadTyped(copy);

  return [Namespace.accessed, testOnly, copied, typed.reached, destructured];
};
