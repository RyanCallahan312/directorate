import { Command, Plugin } from "@opencode/plugin/gui";
import type { Context } from "@opencode/plugin/gui";

import {
  CONFIGURE_DESCRIPTION,
  configureFromHost,
  fromHost,
  isWarning,
  rpcBackend,
  showToast,
} from "./feature/settings/configure-client.ts";
import type { Dialogs } from "./feature/settings/configure-flow.ts";
import { DirectorateRpc } from "./rpc.ts";

export const guiDialogs = (ctx: Context): Dialogs => ({
  alert: (o) => fromHost(() => ctx.dialogs.alert(o)),
  confirm: (o) => fromHost(() => ctx.dialogs.confirm(o)),
  path: (p) => p,
  prompt: (o) => fromHost(() => ctx.dialogs.prompt(o)),
  select: (o) =>
    fromHost(() =>
      ctx.dialogs.select({
        ...o,
        options: o.options.flatMap(({ disabled, ...option }) =>
          disabled ? [] : [option]
        ),
      })
    ),
  toast: (o) =>
    showToast(() => {
      ctx.toast.show({
        description: o.description,
        title: o.title ?? "The Directorate",
        variant: isWarning(o.variant) ? "default" : o.variant,
      });
    }),
});

export const configureInGui = (ctx: Context): Promise<void> => {
  const invocationSession = ctx.sessions.current();

  const serverRpc = (invocationSession?.server.client ?? ctx.client).rpc(
    DirectorateRpc
  );

  return configureFromHost(
    guiDialogs(ctx),
    rpcBackend(serverRpc, { location: invocationSession?.location }),
    ctx.signal
  );
};

export default Plugin.define({
  setup(ctx) {
    ctx.add(Command, () => ({
      description: CONFIGURE_DESCRIPTION,
      group: "The Directorate",
      id: "configure",
      keywords: "directorate review panel seats lenses budget settings",
      run: () => configureInGui(ctx),
      slash: { name: "directorate-configure" },
      title: "Configure The Directorate",
    }));
  },
});
