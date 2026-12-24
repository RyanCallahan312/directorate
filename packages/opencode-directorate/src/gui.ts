import type {
  Step,
  StepInput,
  SettingsView,
  WriteInput,
  WriteResult,
} from "#settings/rpc.ts";

const setup = (ctx: WindowContext) => {
  let disposed = false;
  ctx.Disposing.Connect(() => {
    disposed = true;
  });
  ctx.AddCommand({
    id: "configure",
    title: "Configure The Directorate",
    slash: { name: "directorate-configure" },
    run: async () => {
      const dialogs = ctx.GetService("Dialog");
      const server = ctx.GetService("Server");

      const tab = ctx
        .GetService("Tabs")
        .List()
        .find((t) => t.active);

      const target: ServerRequestOptions = {
        server: tab?.server ?? ctx.GetService("Servers").Current() ?? "local",
      };

      if (tab?.directory !== undefined && tab.directory !== "") {
        target.directory = tab.directory;
      }

      interface RpcPayload<A> {
        readonly message?: string;
        readonly output?: A;
      }

      const call = async <A>(
        method: string,
        input?: StepInput | WriteInput
      ): Promise<A> => {
        const response = await server.RpcAsync<
          RpcPayload<A>,
          StepInput | WriteInput
        >("directorate", method, input, target);

        if (!response.ok || response.json?.output === undefined) {
          throw new Error(
            response.json?.message ??
              response.error ??
              "Directorate settings unavailable"
          );
        }

        return response.json.output;
      };

      try {
        const snapshot = await call<SettingsView>("settings");
        const answers: (string | boolean | null)[] = [];

        const advance = async (): Promise<void> => {
          if (disposed) {
            return;
          }

          const step = await call<Step>("step", { snapshot, answers });

          if (disposed) {
            return;
          }

          if ("input" in step) {
            const out = await call<WriteResult>("write", step.input);

            if (!disposed) {
              ctx
                .GetService("Toast")
                .Success(
                  "The Directorate",
                  `${out.removed ? "Revoked" : "<Filed/Saved>"} ${out.path}. Effective: ${out.effective}.`
                );
            }

            return;
          }

          if ("title" in step) {
            const actions = {
              select: async () => {
                const options =
                  step.options === undefined ? [] : [...step.options];

                return await dialogs.SelectAsync({
                  ...step,
                  options,
                });
              },
              confirm: async () => await dialogs.ConfirmAsync(step),
              prompt: async () => await dialogs.PromptAsync(step),
              alert: async () => {
                await dialogs.AlertAsync(step);
              },
              toast: () => {
                ctx.GetService("Toast").Info(step.title, step.body);
              },
            };

            answers.push((await actions[step.kind]()) ?? null);
            await advance();
          }
        };

        await advance();
      } catch (error) {
        if (!disposed) {
          await dialogs.AlertAsync({
            title: "The Directorate // Settings",
            body: Error.isError(error) ? error.message : String(error),
          });
        }
      }
    },
  });
};

export default setup;
