import { RuleTester } from "oxlint/plugins-dev";

import { noManualSignalRegistryRule } from "./no-manual-signal-registry.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const registry = { messageId: "registry" };

tester.run(
  "directorate/no-manual-signal-registry",
  noManualSignalRegistryRule,
  {
    invalid: [
      {
        code: "const subscribers = new Set<() => void>(); function subscribe(fn: () => void) { subscribers.add(fn); return () => subscribers.delete(fn); } function publish() { for (const fn of subscribers) fn(); }",
        errors: [registry],
      },
      {
        code: "const NativeSet = globalThis.Set; const listeners = new NativeSet(); const pool = listeners; const sub = (listener) => { const remove = () => pool.delete(listener); listeners.add(listener); return remove; }; const publish = () => pool.forEach((entry) => { const notify = entry; notify(); });",
        errors: [registry],
      },
      {
        code: "const subscribers = new Set(); const subscribe = (fn) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; }; const publish = () => { for (const listener of subscribers.values()) listener(); subscribers.forEach((fn) => fn()); };",
        errors: [registry],
      },
    ],
    valid: [
      "const handles = new Set(); function attach(queue) { handles.add(queue); return () => handles.delete(queue); } function publish(item) { for (const queue of handles) queue.offer(item); }",
      "const subscribers = new Set(); function subscribe(fn, other) { subscribers.add(fn); return () => subscribers.delete(other); } function publish() { for (const fn of subscribers) fn(); }",
      "const subscribers = new Set(); function subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); } function publish() { for (const fn of subscribers) { const fn = render; fn(); } }",
      "function build(Set) { const subscribers = new Set(); function subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); } function publish() { for (const fn of subscribers) fn(); } }",
      "const subscribers = new Set(); function subscribe(fn) { subscribers.add(fn); const remove = () => subscribers.delete(fn); return fn; } function publish() { for (const fn of subscribers) fn(); }",
      "const subscribers = new Set(); const other = new Set(); function subscribe(fn) { subscribers.add(fn); return () => other.delete(fn); } function publish() { subscribers.forEach((fn) => fn()); }",
    ],
  }
);
