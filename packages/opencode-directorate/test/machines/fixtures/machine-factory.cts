const makeMachine = async () => {
  const { setup } = await import("xstate");
  const { createMachine: define } = setup({});

  return define({});
};

void makeMachine();
