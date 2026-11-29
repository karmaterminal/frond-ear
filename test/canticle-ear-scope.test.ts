// canticleStatusFor (#151, 🪨 on #153): the cases the two real-source rows in
// status-ear.test.ts don't reach: a `*:` tune, the `other` share, a field the scope doesn't
// know, and a status with no applied tune.
import assert from "node:assert/strict";
import test from "node:test";

import { canticleStatusFor } from "../src/canticle/ear-scope.ts";

const status = (appliedTune: unknown) => ({
  state: "connected",
  receiveHealth: "ok",
  counts: { malformed_record: 1, live_overflow: 9, live_overflow_tuned: 8 },
  stations: { ops: "EQUIPPED_SPEAKING", "bravo-station": "EQUIPPED_QUIET" },
  liveSet: {
    size: 12,
    max: 4096,
    shares: { "ops:ops.fleet": 3, "bravo-station:ops.fleet": 4, untuned: 5 },
    omitted: { "ops:ops.fleet": { count: 1 }, other: { count: 2 } },
  },
  appliedTune,
  futureField: { "bravo-station": 1 },
});

test("canticle scope: a `*:` tune admits every station and that stream on any station", () => {
  const scoped = canticleStatusFor(
    status({ alpha: ["*:ops.fleet"], bravo: ["bravo-station:x"] }),
    "alpha",
  );
  assert.deepEqual(scoped, {
    state: "connected",
    receiveHealth: "ok",
    counts: { malformed_record: 1 },
    stations: { ops: "EQUIPPED_SPEAKING", "bravo-station": "EQUIPPED_QUIET" },
    liveSet: {
      max: 4096,
      shares: { "ops:ops.fleet": 3, "bravo-station:ops.fleet": 4, untuned: 5 },
      // `other` pools drops of every ear's streams past the per-stream limit: left out.
      omitted: { "ops:ops.fleet": { count: 1 } },
    },
    appliedTune: { alpha: ["*:ops.fleet"] },
    // futureField: a field the scope doesn't know is left out.
  });
});

test("canticle scope: an ear with no applied tune, or a status with none, keeps no keyed field", () => {
  for (const applied of [{ bravo: ["ops:ops.fleet"] }, undefined, "garbled"]) {
    const scoped = canticleStatusFor(status(applied), "alpha") as {
      stations: object;
      liveSet: { shares: object; omitted: object };
      appliedTune: object;
    };
    assert.deepEqual(scoped.stations, {});
    assert.deepEqual(scoped.liveSet.shares, { untuned: 5 });
    assert.deepEqual(scoped.liveSet.omitted, {});
    assert.deepEqual(scoped.appliedTune, {});
  }
});

test("canticle scope: counts keep only the source's own health, and every station-traffic tally is left out", () => {
  const scoped = canticleStatusFor(
    {
      state: "listening",
      onAir: 6,
      journal: 2,
      evidence: { "bad-signature": 5 },
      joinSnapshot: "complete",
      joinSnapshotFrames: 40,
      joinSnapshotOmitted: 3,
      counts: {
        saveFailures: 0,
        malformed_record: 1,
        records_lost: 2,
        live_overflow_untuned: 3,
        snapshot_seq: 1,
        datagrams: 11,
        items: 6,
        evidence: 5,
        expired_on_arrival: 10,
        not_deliverable_over_quota: 10,
        snapshot_frames: 40,
        live_overflow: 9,
        live_overflow_tuned: 8,
        a_count_added_later: 1,
      },
      appliedTune: { alpha: ["ops:ops.fleet"] },
    },
    "alpha",
  );
  assert.deepEqual(scoped, {
    state: "listening",
    joinSnapshot: "complete",
    counts: {
      saveFailures: 0,
      malformed_record: 1,
      records_lost: 2,
      live_overflow_untuned: 3,
      snapshot_seq: 1,
    },
    appliedTune: { alpha: ["ops:ops.fleet"] },
  });
});
