import { createMachine as define, setup } from "xstate";

const { createMachine: assemble } = setup({});

export const aliasProbe = define({});
export const setupAliasProbe = assemble({});

const unrelated = { createMachine: () => "not a statechart" };

export const lookalike = unrelated.createMachine();
