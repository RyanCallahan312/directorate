const makeMachine = async () => {
  const { setup } = await import("xstate");
  const machineSetup = setup({});
  const define = machineSetup.createMachine.bind(machineSetup);

  return define({});
};

void makeMachine();
