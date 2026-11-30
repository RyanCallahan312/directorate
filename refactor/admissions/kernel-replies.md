# §6.6 reply-channel characterization

One check in `packages/opencode-directorate/test/mailroom.test.ts` uses the real `Mailroom.channel` through the existing Mailroom fixture. It opens the same request ID in two channels and two more IDs in the first channel. Results:

- The first reply for an open, pending entry returns `true`. The returned Deferred holds the exact supplied `Exit` object, for success and for typed failure.
- A duplicate before `forget` returns `false`; polling the completed Deferred still yields the first `Exit`. A reply after `forget` also returns `false`, even if it would have been the first reply. Polling the forgotten pending Deferred still yields `None`: forgetting removes the registration without completing its Deferred.
- Forgetting in one channel leaves both the same ID in another channel and a different ID in the first channel able to accept their own first replies.

The boolean alone does not distinguish an already-completed entry from an unregistered key. In the baseline source, completion leaves the entry registered until `forget`; the duplicate gets `false` from `Deferred.succeed`, while an unregistered key gets `false` from the missing-entry branch. The check observes completion and dropped late delivery via polling, not via access to the registry or by awaiting a pending Deferred.

## Replay and matched negative

On Node 24.11.0, Bun 1.3.14, and package-local Effect 4.1.0, the selected test passed **1/1** both on `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and on `501ef8c14ca3de68b4bff0d3843d7cd585949739` plus the test overlay. The negative was a separate `sem-base` archive with the identical overlay and only the edit below. It exited **1** with `AssertionError [ERR_ASSERTION]: exact first success Exit` (`strictEqual`), not a timeout or a load error. The mutation rebuilds the successful `Exit` with the same payload rather than preserving its reference.

From the candidate root with frozen-installed dependencies, set `scratch` to a fresh scratch directory:

```sh
pkg=packages/opencode-directorate
pattern='^reply channels isolate requests'
for side in positive negative; do
  mkdir "$scratch/$side"
  git archive sem-base package.json "$pkg" | tar -x -C "$scratch/$side"
  git show "cd78a1b:$pkg/test/mailroom.test.ts" > "$scratch/$side/$pkg/test/mailroom.test.ts"
  ln -s "$PWD/node_modules" "$scratch/$side/node_modules"
  ln -s "$PWD/$pkg/node_modules" "$scratch/$side/$pkg/node_modules"
done
bun run --cwd "$scratch/positive/$pkg" test:file --test-name-pattern "$pattern" test/mailroom.test.ts
bun run --cwd "$pkg" test:file --test-name-pattern "$pattern" test/mailroom.test.ts
```

In the negative archive only, change `src/platform/mailroom.ts` in `channelOf.reply`:

```diff
-        return reply ? Deferred.succeed(reply, exit) : Effect.succeed(false);
+        return reply
+          ? Deferred.succeed(reply, Exit.isSuccess(exit) ? Exit.succeed(exit.value) : exit)
+          : Effect.succeed(false);
```

```sh
bun run --cwd "$scratch/negative/$pkg" test:file --test-name-pattern "$pattern" test/mailroom.test.ts
```

The two archives, three runner logs, and production diff are retained in the local OpenCode scratch directory `kernel-replies.xh8Yhj`.
