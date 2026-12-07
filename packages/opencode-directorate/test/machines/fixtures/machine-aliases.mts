import { setupEffect } from "@xstate/effect";
import { createMachine as define, setup } from "xstate";

const { createMachine: assemble } = setup({});
const { createMachine: assembleEffect } = setupEffect({});

export const aliasProbe = define({});
export const setupAliasProbe = assemble({});
export const effectAliasProbe = assembleEffect({});

const unrelated = { createMachine: () => "not a statechart" };

export const lookalike = unrelated.createMachine();
