// Agents: what every Directorate agent of a kind is and may do. The slice's entry: agent registration, permission.evaluate,
// and what an agent holds in its session prefix.
export {
  lockdown,
  registerAccess,
  unconfirmed,
  withholdHarness,
} from "./access.ts";

export { registerBundled } from "./registration.ts";
