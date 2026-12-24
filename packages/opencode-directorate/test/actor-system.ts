import type { AnyActorSystem } from "xstate";

// Why: EffectActor inherits its system from AnyActor, which erases the registry type.
export const actorSystemOf = (actor: { readonly system: AnyActorSystem }) =>
  actor.system;
