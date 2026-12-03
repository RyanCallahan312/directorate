// Which drawn branch of a function transition each reported step took.
//
// A coverage id names source, event and the transition's index, not the
// branch, so a step is matched to a branch by the states it left active. A
// targeted branch fits when its target is active after the step; a targetless
// one fits when the step left every active state as it was. A step that fits
// one branch covers it. A step that fits several (a targetless edit and a
// re-entry of the same state, say) is ambiguous: it covers none of them.
//
// `paths` are runs of steps `{ event, active }`, `active` being the ids of the
// state nodes active after the step. A step with event `xstate.init` only
// records the starting states. Until a run has them, a step's source may not
// have been active, so its candidate branches are ambiguous too.
//
// `branches` maps `${source}\n${event}` to the drawn edges of a transition
// with more than one: `{ id, targetId }`, with no `targetId` when targetless.

export const INIT = 'xstate.init';

const same = (a, b) => a.length === b.length && a.every((id) => b.includes(id));

export function attributeBranches(paths, branches) {
  const covered = new Set();
  const ambiguous = new Set();
  for (const steps of paths) {
    let before;
    for (const { event, active } of steps) {
      if (event === INIT) {
        before = active;
        continue;
      }
      for (const [key, edges] of branches) {
        const [source, type] = key.split('\n');
        if (type !== event || (before && !before.includes(source))) continue;
        const fits = edges.filter((e) =>
          e.targetId === undefined ? before !== undefined && same(before, active) : active.includes(e.targetId)
        );
        if (before && fits.length === 1) covered.add(fits[0].id);
        else for (const e of before ? fits : edges) ambiguous.add(e.id);
      }
      before = active;
    }
  }
  for (const id of covered) ambiguous.delete(id);
  return { covered, ambiguous };
}
