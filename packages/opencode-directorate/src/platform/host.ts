import type { Plugin } from "@opencode/plugin/effect";
import { Context } from "effect";

export class Host extends Context.Service<Host, Plugin.Context>()(
  "directorate/Host"
) {}
