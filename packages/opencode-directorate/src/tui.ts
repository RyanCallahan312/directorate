import type { Plugin } from "@opencode/plugin/tui";
import { Function } from "effect";

import {
  CONFIGURE_DESCRIPTION,
  configureFromHost,
  fromHost,
  rpcBackend,
  showToast,
} from "#settings/configure-client.ts";
import type { Dialogs } from "#settings/configure-flow.ts";
import { DirectorateRpc } from "#settings/rpc.ts";

const terminalToast = (
  toast: Plugin.Context["ui"]["toast"],
  { description, title, variant }: Parameters<Dialogs["toast"]>[0]
) =>
  showToast(() => {
    const options = { message: description, variant };
    toast.show(title === undefined ? options : { ...options, title });
  });

declare const selectDialog: Dialogs["select"];

type SelectOptions<V> = Parameters<typeof selectDialog<V>>[0];

const tuiDialogs = (context: Plugin.Context): Dialogs => {
  const { dialog, toast, format } = context.ui;

  return {
    alert: (o) =>
      fromHost(
        dialog.alert.bind(dialog, { message: o.description, title: o.title })
      ),
    confirm: (o) =>
      fromHost(
        dialog.confirm.bind(dialog, {
          label: { cancel: o.cancel, confirm: o.confirm },
          message: o.description,
          title: o.title,
        })
      ),
    path: (p) => format.path(p),
    prompt: (o) => fromHost(dialog.prompt.bind(dialog, o)),
    select: <V>(o: SelectOptions<V>) => {
      const select = dialog.select.bind(dialog);

      return fromHost(
        (select<V | undefined>).bind(undefined, {
          ...o,
          options: o.options.map(({ group, ...rest }) =>
            group === undefined ? rest : { ...rest, category: group }
          ),
        })
      );
    },
    toast: (options) => terminalToast(toast, options),
  };
};

const configureInTerminal = Function.flow((context: Plugin.Context) => {
  const location = context.location ?? context.data.location.default();

  return [
    tuiDialogs(context),
    rpcBackend(context.client.rpc(DirectorateRpc), { location }),
  ] satisfies Parameters<typeof configureFromHost>;
}, Function.tupled(configureFromHost));

const plugin: Plugin.Definition = {
  id: "directorate",
  setup(context) {
    context.keymap.layer(() => ({
      commands: [
        {
          description: CONFIGURE_DESCRIPTION,
          group: "The Directorate",
          id: "directorate.configure",
          palette: true,
          run: configureInTerminal.bind(undefined, context),
          slash: { name: "directorate-configure" },
          title: "Configure The Directorate",
        },
      ],
      mode: "global",
    }));
  },
};

export default plugin;
