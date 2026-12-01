# Review settings delivery

## Direct settings request and writer stop

The prefix hook opens the reply slot for its request ID, then sends `GET_SETTINGS_LINE` directly to the Review actor running here. It does not hydrate a writer or queue behind Review work. If the direct send reaches a running actor, the hook races that reply against the actor stopping, within the existing hook deadline. The caller forgets the reply slot on exit. A request not served by the writer leaves the prefix hook to read unfrozen settings.
