import type { Plugin } from "@opencode/plugin/tui";

import {
  CONFIGURE_DESCRIPTION,
  configureFromHost,
  fromHost,
  rpcBackend,
  showToast,
} from "./feature/settings/configure-client.ts";
import type { Dialogs } from "./feature/settings/configure-flow.ts";
import { DirectorateRpc } from "./rpc.ts";

const terminalToast = (
  toast: Plugin.Context["ui"]["toast"],
  { description, title, variant }: Parameters<Dialogs["toast"]>[0]
) =>
  showToast(() => {
    const options = { message: description, variant };
    toast.show(title === undefined ? options : { ...options, title });
  });

export const tuiDialogs = (context: Plugin.Context): Dialogs => {
  const { dialog, toast, format } = context.ui;

  return {
    alert: (o) =>
      fromHost(() => dialog.alert({ message: o.description, title: o.title })),
    confirm: (o) =>
      fromHost(() =>
        dialog.confirm({
          label: { cancel: o.cancel, confirm: o.confirm },
          message: o.description,
          title: o.title,
        })
      ),
    path: (p) => format.path(p),
    prompt: (o) => fromHost(() => dialog.prompt(o)),
    select: (o) =>
      fromHost(() =>
        dialog.select({
          ...o,
          options: o.options.map(({ group, ...rest }) =>
            group === undefined ? rest : { ...rest, category: group }
          ),
        })
      ),
    toast: (options) => terminalToast(toast, options),
  };
};

const configureInTerminal = (context: Plugin.Context) => {
  const location = context.location ?? context.data.location.default();

  return configureFromHost(
    tuiDialogs(context),
    rpcBackend(context.client.rpc(DirectorateRpc), { location })
  );
};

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
          run: () => configureInTerminal(context),
          slash: { name: "directorate-configure" },
          title: "Configure The Directorate",
        },
      ],
      mode: "global",
    }));
  },
};

export default plugin;
