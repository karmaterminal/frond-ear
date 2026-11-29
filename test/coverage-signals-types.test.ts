// frond-ear#150 slice 2, 🌫's metadata pin: a compiler negative control on the admission type.
// The byte scans in coverage-signals.test.ts prove the sentinels they chose; this proves the
// shape. `pnpm typecheck` compiles this file: each `@ts-expect-error` below must find its
// error, or the directive itself fails the build. So if CoverageArrival ever became a plain
// structural type, an object carrying a payload field could pass for an arrival, every
// directive here would go unused, and typecheck would fail.
import assert from "node:assert/strict";
import test from "node:test";

import {
  ARRIVAL_FIELDS,
  CoverageArrival,
} from "../src/canticle/coverage-arrival.ts";
import type { CoverageStep } from "../src/canticle/coverage.ts";
import type { LiveItem } from "../src/canticle/receptor.ts";

const fields = {
  station: "ops",
  stream: "a",
  key: "f6eecf2f43082a97",
  epoch: 7,
  seq: "1",
  origin: "live" as const,
  localExpiryAt: 1_790_000_060_000,
  expired: false,
  after: 0,
};

/** The structural twin of an arrival, plus the payload fields an item carries. */
type ArrivalLookalike = typeof fields & {
  text: string;
  purpose: string;
  stateKey: string;
  principal: string;
};

export function compileOnly(item: LiveItem, lookalike: ArrivalLookalike): void {
  const real = CoverageArrival.of(fields);
  // @ts-expect-error a structural twin (no brand) is not an arrival
  const twin: CoverageArrival = { ...fields };
  // Not a fresh literal, so no excess-property check: only the brand can refuse it.
  const spread = { ...real, text: "payload" };
  // @ts-expect-error a spread copy of a real arrival loses the brand, so a payload field can't ride on it
  const widened: CoverageArrival = spread;
  // @ts-expect-error an alias carrying payload fields is not an arrival
  const aliased: CoverageArrival = lookalike;
  // @ts-expect-error a whole live item is not an arrival either
  const whole: CoverageArrival = item;
  // @ts-expect-error nor can a step carry one
  const step: Pick<CoverageStep, "arrivals"> = { arrivals: [lookalike] };
  void [twin, widened, aliased, whole, step];
}

// @ts-expect-error nobody can subclass it to add a field: its constructor is private
export class Leaky extends CoverageArrival {
  text = "payload";
}

test("an arrival holds exactly the allowed fields, whatever object it was made from", () => {
  const fromItem = CoverageArrival.of({
    ...fields,
    text: "payload",
    purpose: "payload",
    body: { text: "payload" },
  } as typeof fields);
  assert.deepEqual(Object.keys(fromItem), [...ARRIVAL_FIELDS]);
  assert.equal(JSON.stringify(fromItem).includes("payload"), false);
  assert.ok(Object.isFrozen(fromItem));
  assert.equal(CoverageArrival.is(fromItem), true);
  assert.equal(CoverageArrival.is({ ...fields }), false);
});
