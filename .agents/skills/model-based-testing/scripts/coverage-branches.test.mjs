import assert from 'node:assert/strict';
import { test } from 'node:test';

import { attributeBranches, INIT } from './coverage-branches.mjs';

// `form` handles EDIT with a function transition: an ordinary edit updates
// context without a target, a restart re-enters `form`, and a finished edit
// goes to `done`.
const edit = { id: 'edit', targetId: undefined };
const restart = { id: 'restart', targetId: 'm.form' };
const finish = { id: 'finish', targetId: 'm.done' };
const form = ['m', 'm.form'];
const done = ['m', 'm.done'];
const init = { event: INIT, active: form };

const run = (steps, edges = [edit, restart]) => {
  const { covered, ambiguous } = attributeBranches([steps], new Map([['m.form\nEDIT', edges]]));
  return { covered: [...covered].sort(), ambiguous: [...ambiguous].sort() };
};

test('an ordinary edit that leaves form active does not cover the restart', () => {
  assert.deepEqual(run([init, { event: 'EDIT', active: form }]), {
    covered: [],
    ambiguous: ['edit', 'restart']
  });
});

test('a step that fits one branch covers that branch alone', () => {
  assert.deepEqual(run([init, { event: 'EDIT', active: done }], [edit, finish]), {
    covered: ['finish'],
    ambiguous: []
  });
  assert.deepEqual(run([init, { event: 'EDIT', active: form }], [edit, finish]), {
    covered: ['edit'],
    ambiguous: []
  });
});

test('a step whose source was not active covers nothing', () => {
  const elsewhere = ['m', 'm.idle'];
  assert.deepEqual(
    run([{ event: INIT, active: elsewhere }, { event: 'EDIT', active: done }], [edit, finish]),
    { covered: [], ambiguous: [] }
  );
});

test('without the starting states, the first step covers no branch', () => {
  assert.deepEqual(run([{ event: 'EDIT', active: done }], [edit, finish]), {
    covered: [],
    ambiguous: ['edit', 'finish']
  });
  assert.deepEqual(
    run([{ event: 'EDIT', active: form }, { event: 'EDIT', active: done }], [edit, finish]),
    { covered: ['finish'], ambiguous: ['edit'] }
  );
});

test('a later step that fits one branch clears its ambiguity', () => {
  const { covered, ambiguous } = attributeBranches(
    [[init, { event: 'EDIT', active: form }], [init, { event: 'EDIT', active: done }]],
    new Map([['m.form\nEDIT', [edit, restart, finish]]])
  );
  assert.deepEqual([...covered], ['finish']);
  assert.deepEqual([...ambiguous].sort(), ['edit', 'restart']);
});
