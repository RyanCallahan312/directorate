import { Command, Plugin } from "@opencode/plugin/gui";
import type { Context } from "@opencode/plugin/gui";
import { Function } from "effect";

import {
  CONFIGURE_DESCRIPTION,
  configureFromHost,
  fromHost,
  isWarning,
  rpcBackend,
  showToast,
} from "#settings/configure-client.ts";
import type { DialogChoice, Dialogs } from "#settings/configure-flow.ts";
import { DirectorateRpc } from "#settings/rpc.ts";

const enabledDesktopChoices = <V>(choices: readonly DialogChoice<V>[]) =>
  choices.flatMap(({ disabled, ...option }) =>
    disabled === true ? [] : [option]
  );

const desktopToastVariant = (
  variant: Parameters<Dialogs["toast"]>[0]["variant"]
) => (isWarning(variant) ? "default" : variant);

declare const selectDialog: Dialogs["select"];

type SelectOptions<V> = Parameters<typeof selectDialog<V>>[0];

const guiDialogs = (ctx: Context): Dialogs => ({
  alert: (o) => fromHost(ctx.dialogs.alert.bind(ctx.dialogs, o)),
  confirm: (o) => fromHost(ctx.dialogs.confirm.bind(ctx.dialogs, o)),
  path: (p) => p,
  prompt: (o) => fromHost(ctx.dialogs.prompt.bind(ctx.dialogs, o)),
  select: <V>(o: SelectOptions<V>) => {
    const select = ctx.dialogs.select.bind(ctx.dialogs);

    return fromHost(
      (select<V | undefined>).bind(undefined, {
        ...o,
        options: enabledDesktopChoices(o.options),
      })
    );
  },
  toast: (o) =>
    showToast(() => {
      ctx.toast.show({
        description: o.description,
        title: o.title ?? "The Directorate",
        variant: desktopToastVariant(o.variant),
      });
    }),
});

export const configureInGui = Function.flow((ctx: Context) => {
  const invocationSession = ctx.sessions.current();

  const serverRpc = (invocationSession?.server.client ?? ctx.client).rpc(
    DirectorateRpc
  );

  return [
    guiDialogs(ctx),
    rpcBackend(serverRpc, { location: invocationSession?.location }),
    ctx.signal,
  ] satisfies Parameters<typeof configureFromHost>;
}, Function.tupled(configureFromHost));

export default Plugin.define({
  setup(ctx) {
    ctx.add(Command, () => ({
      description: CONFIGURE_DESCRIPTION,
      group: "The Directorate",
      id: "configure",
      keywords: "directorate review panel seats lenses budget settings",
      run: configureInGui.bind(undefined, ctx),
      slash: { name: "directorate-configure" },
      title: "Configure The Directorate",
    }));
  },
});
