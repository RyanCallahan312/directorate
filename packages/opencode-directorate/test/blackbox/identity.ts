import { isNumber, isObject, isString } from "effect/Predicate";

import type { FreshId, RawTrace, TraceValue } from "./trace.ts";

const rootNames = ["STATE", "REPO", "HOME"] as const;
const sealParts = /^(?<prefix>directorate-\d{14}-)[a-f\d]{6}$/u;

type Token = readonly [kind: FreshId["kind"] | "root", origin: string];

interface Identity {
  readonly origins: ReadonlySet<string>;
  readonly text: (value: string) => string;
  readonly value: (value: TraceValue, field?: string) => TraceValue;
}

const alternatives = (values: Iterable<string>) =>
  [...values]
    .toSorted((a, b) => b.length - a.length)
    .map((raw) => RegExp.escape(raw))
    .join("|");

export const identity = (
  trace: RawTrace
): Identity | { readonly error: string } => {
  const origins = new Set<string>();
  const seen = new Set<string | number>();
  const texts = new Map<string, Token>();
  const roots = new Map<string, Token>();
  const pids = new Map<number, Token>();

  // server.lease (records/lease.ts) supplies PID and lease token; Mailroom supplies the
  // activation epoch and request IDs. Review lifecycle supplies only the seal suffix.
  // Ship submission and Review recovery wake use SDK SessionMessage.ID.create().
  for (const { kind, origin, value } of trace.freshIds) {
    const token: Token = [kind, origin];
    const logical = JSON.stringify(token);

    if (!origin || origins.has(logical) || seen.has(value)) {
      return {
        error: `duplicate or empty fresh identity origin: ${logical} (${value})`,
      };
    }

    origins.add(logical);
    seen.add(value);

    if (kind === "pid") {
      if (!isNumber(value) || !Number.isSafeInteger(value) || value < 1) {
        return { error: `invalid lease PID: ${value}` };
      }

      pids.set(value, token);
    } else {
      if (
        !isString(value) ||
        !value ||
        (kind === "seal" && !sealParts.test(value))
      ) {
        return { error: `invalid ${kind} identity: ${value}` };
      }

      texts.set(value, token);
    }
  }

  for (const name of rootNames) {
    const value = trace.roots[name];

    if (value !== undefined) {
      if (!value.startsWith("/") || value.endsWith("/") || roots.has(value)) {
        return { error: `invalid ${name} root: ${value}` };
      }

      roots.set(value, ["root", name]);
    }
  }

  const patterns = [];

  if (roots.size > 0) {
    patterns.push(
      String.raw`(?<![\w/.-])(?:${alternatives(roots.keys())})(?=/|$|[\s"'(),:;<>\x60\]}])`
    );
  }

  if (texts.size > 0) {
    patterns.push(
      String.raw`(?<![\w-])(?:${alternatives(texts.keys())})(?![\w-])`
    );
  }

  const matcher = new RegExp(patterns.join("|"), "gu");

  const text = (raw: string) => {
    const parts: (string | Token)[] = [];
    let offset = 0;

    if (patterns.length > 0) {
      for (const match of raw.matchAll(matcher)) {
        const [key] = match;
        const token = roots.get(key) ?? texts.get(key);

        if (token) {
          const prefix =
            token[0] === "seal"
              ? (sealParts.exec(key)?.groups?.prefix ?? "")
              : "";

          parts.push(raw.slice(offset, match.index) + prefix, token);
          offset = match.index + key.length;
        }
      }
    }

    parts.push(raw.slice(offset));

    // Encode literal text too, so input cannot impersonate a normalization token.
    return JSON.stringify(parts);
  };

  const value = (raw: TraceValue, field?: string): TraceValue => {
    if (isString(raw)) {
      return text(raw);
    }

    if (field === "pid" && isNumber(raw)) {
      const token = pids.get(raw);

      if (token) {
        return JSON.stringify(token);
      }
    }

    if (Array.isArray(raw)) {
      return raw.map((item: TraceValue) => value(item));
    }

    if (isObject(raw)) {
      return Object.fromEntries(
        Object.entries(raw).map(([key, item]) => [text(key), value(item, key)])
      );
    }

    return raw;
  };

  return { origins, text, value };
};
