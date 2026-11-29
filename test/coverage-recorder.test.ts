// frond-ear#150 slice 1: the coverage recorder, driven by synthetic ordered steps. Each test
// names the case it pins: 🌫's design cut (comment 7242754375), his four cuts on the scope
// yes, and gloss's build plan (comment 7247133856). Fixtures only, never a live daemon.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  type CoverageBounds,
  type CoverageCondition,
  type CoverageStep,
  conditionVerdict,
  CoverageRecorder,
  CoverageStore,
} from "../src/canticle/coverage.ts";

const T0 = 1_790_000_000_000;
const OK: CoverageCondition = {
  source: "host-daemon",
  state: "connected",
  listener: "listening",
  landed: true,
  snapshot: "complete",
  health: "ok",
  reasons: [],
  muted: false,
  breaker: "closed",
  run: "run-a",
  conn: 1,
};
type Row = Record<string, unknown>;

/** A recorder on its own file, and a source feeding it ordered steps on one clock. */
function rig(
  options: {
    ears?: string[];
    bounds?: Partial<CoverageBounds>;
    path?: string;
    contract?: "host-daemon/1" | "unproven";
    store?: CoverageStore;
  } = {},
) {
  const path =
    options.path ?? join(mkdtempSync(join(tmpdir(), "fe-cov-")), "coverage.db");
  const clock = { at: T0, mono: 10_000, recorderAhead: 0 };
  const rec = new CoverageRecorder({
    store: options.store ?? new CoverageStore(path, "test-daemon"),
    contract: options.contract ?? "host-daemon/1",
    ears: options.ears ?? ["gloss"],
    ...(options.bounds ? { bounds: options.bounds } : {}),
    monotonic: () => clock.mono + clock.recorderAhead,
    now: () => clock.at,
  });
  let seq = 0;
  const step = (
    partial: Partial<Omit<CoverageStep, "seq" | "at" | "mono">> & {
      dt?: number;
      seq?: number;
      at?: number;
      mono?: number;
    } = {},
  ) => {
    const { dt = 1_000, ...rest } = partial;
    clock.at += dt;
    clock.mono += dt;
    const s: CoverageStep = {
      seq: rest.seq ?? ++seq,
      at: rest.at ?? clock.at,
      mono: rest.mono ?? clock.mono,
      cause: rest.cause ?? "line",
      condition: rest.condition ?? OK,
      breaks: rest.breaks ?? [],
      admissions: rest.admissions ?? [],
      ...(rest.progress !== undefined ? { progress: rest.progress } : {}),
      ...(rest.tune !== undefined ? { tune: rest.tune } : {}),
      ...(rest.baseline === true ? { baseline: true as const } : {}),
    };
    if (rest.seq !== undefined) seq = rest.seq;
    rec.step(s);
    return s;
  };
  let recSeq = 100;
  let primed = false;
  /**
   * A record read in order on a healthy link. The rig's first is also the connection's
   * fresh baseline (its join snapshot's end); `fresh` makes a later one so.
   */
  const record = (
    extra: Partial<CoverageStep> & { dt?: number; fresh?: boolean } = {},
  ) => {
    const { fresh, ...rest } = extra;
    const baseline = fresh === true || !primed;
    primed = true;
    return step({
      progress: { recSeq: ++recSeq },
      ...(baseline ? { baseline: true as const } : {}),
      ...rest,
    });
  };
  const page = (
    ear = "gloss",
    more: { subject?: string; cursor?: string } = {},
  ) => {
    const r = rec.exportPage({ ear, ...more });
    if (!r.ok) throw new Error(r.text);
    return r.doc as Row & { rows: Row[]; page: Row; cut: Row };
  };
  const intervals = (ear = "gloss", subject?: string) =>
    page(ear, subject ? { subject } : {}).rows.filter(
      (r) => r.kind === "interval",
    );
  const subjectRow = (subject: string, ear = "gloss") =>
    page(ear, { subject }).rows.find((r) => r.kind === "subject")!;
  return { rec, path, clock, step, record, page, intervals, subjectRow };
}

const iso = (ms: number) => new Date(ms).toISOString();

test("§1 words: only host-daemon connected + listening + landed + complete snapshot + health ok, unmuted, breaker closed opens coverage", () => {
  assert.deepEqual(conditionVerdict(OK), { ok: true });
  const cases: Array<[Partial<CoverageCondition>, string]> = [
    [{ source: "embedded" }, "source_unproven"],
    [{ state: "connecting", listener: "not listening" }, "link_down"],
    [{ state: "backoff", listener: "not listening" }, "link_down"],
    [{ state: "stopped", listener: "not listening" }, "link_down"],
    [{ state: "starting" }, "unknown_state"],
    [{ state: "refused", listener: "not listening" }, "unknown_state"],
    [{ state: "disabled", listener: "not listening" }, "unknown_state"],
    [{ state: "connected_v2" }, "unknown_state"],
    [{ listener: "humming" as never }, "unknown_state"],
    [{ listener: "blind" }, "not_listening"],
    [{ listener: "ended", health: "stopped" }, "source_ended"],
    [{ listener: "not listening", health: "failed" }, "receiver_unhealthy"],
    [{ landed: false }, "awaiting_landing"],
    [{ run: null }, "awaiting_landing"],
    [{ snapshot: "pending" }, "joined_late"],
    [{ snapshot: "truncated" }, "joined_late"],
    [{ snapshot: "unsupported" }, "joined_late"],
    [{ health: "degraded", reasons: ["joined_late"] }, "receiver_unhealthy"],
    [{ reasons: ["some_future_reason"] }, "receiver_unhealthy"],
    [{ health: "degraded", reasons: [] }, "receiver_unhealthy"],
    [{ health: "starting" }, "receiver_unhealthy"],
    [{ muted: true }, "host_mute"],
    [{ breaker: "open" }, "breaker_not_closed"],
    [{ breaker: "half_open" }, "breaker_not_closed"],
    [{ breaker: null }, "breaker_not_closed"],
    // A contradiction between the two projections is not another healthy read (🌿 fe#147 r10).
    [{ state: "backoff", listener: "listening" }, "link_disagreement"],
    [{ state: "connecting", listener: "blind" }, "link_disagreement"],
    [{ listener: "not listening" }, "link_disagreement"],
    [{ listener: "ended" }, "link_disagreement"],
  ];
  for (const [over, reason] of cases) {
    assert.deepEqual(
      conditionVerdict({ ...OK, ...over }),
      { ok: false, reason },
      JSON.stringify(over),
    );
  }
  // Words that record past events, already recorded as ordered breaks, don't bar a new
  // baseline: a rejoin keeps records_lost standing by design (records.ts).
  assert.deepEqual(
    conditionVerdict({
      ...OK,
      health: "degraded",
      reasons: ["records_lost", "run_restarted_without_bye"],
    }),
    { ok: true },
  );
});

test("§1 words through the recorder: every non-coverage condition closes an open interval with its reason and none opens under it", () => {
  for (const [over, reason] of [
    [{ state: "backoff", listener: "not listening" }, "link_down"],
    [{ snapshot: "pending" }, "joined_late"],
    [{ muted: true }, "host_mute"],
    [{ state: "backoff", listener: "listening" }, "link_disagreement"],
    [{ state: "connected_v2" }, "unknown_state"],
  ] as Array<[Partial<CoverageCondition>, string]>) {
    const r = rig();
    r.step({ cause: "tune", tune: { gloss: ["ops:fleet"] } });
    r.record();
    assert.equal(r.intervals().length, 1);
    r.record({ condition: { ...OK, ...over } });
    r.record({ condition: { ...OK, ...over } });
    const rows = r.intervals();
    assert.equal(rows.length, 1, JSON.stringify(over));
    assert.equal(rows[0]!.state, "closed");
    assert.equal(rows[0]!.close_reason, reason);
    assert.equal(r.subjectRow("ops:fleet").coverage, "unknown");
  }
});

test("cut (1): only a certified processing step opens or extends; a healthy condition alone, a timer or a checkpoint never does", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:fleet"] } });
  r.step(); // healthy condition, nothing processed: no evidence
  assert.equal(r.intervals().length, 0);
  assert.equal(r.subjectRow("ops:fleet").coverage, "unknown");
  const first = r.record();
  const opened = r.intervals()[0]!;
  assert.equal(opened.from, iso(first.at));
  assert.equal(opened.through, iso(first.at));
  // Healthy steps with no record processed, and a checkpoint long after: `through` stays.
  r.step({ dt: 30_000 });
  r.step({ dt: 30_000, cause: "connect" });
  r.clock.at += 600_000;
  r.clock.mono += 600_000;
  r.rec.checkpoint();
  const held = r.intervals()[0]!;
  assert.equal(held.through, iso(first.at));
  const second = r.record({ dt: 1 });
  assert.equal(r.intervals()[0]!.through, iso(second.at));
  assert.equal(r.intervals()[0]!.through_rec_seq, 102);
});

test("cut (2): up→down→up wholly between two polls never reads as one interval, and the later healthy read erases nothing", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:fleet"] } });
  const up = r.record();
  const before = r.page();
  assert.equal(
    before.rows.find((x) => x.kind === "subject")!.coverage,
    "evidence",
  );
  // Between polls: down, then up again.
  const last = r.record();
  const down = r.step({
    cause: "close",
    condition: { ...OK, state: "backoff", listener: "not listening" },
  });
  r.step({
    cause: "attempt",
    condition: { ...OK, state: "connecting", listener: "not listening" },
  });
  r.step({ cause: "connect", condition: { ...OK, conn: 2, landed: false } });
  const back = r.record({ condition: { ...OK, conn: 2 }, fresh: true });
  r.record({ condition: { ...OK, conn: 2 } });
  const rows = r.intervals();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    [rows[0]!.state, rows[0]!.from, rows[0]!.through, rows[0]!.closed_at],
    ["closed", iso(up.at), iso(last.at), iso(down.at)],
  );
  assert.equal(rows[0]!.close_reason, "link_down");
  assert.equal(rows[1]!.state, "open");
  assert.equal(rows[1]!.from, iso(back.at), "no retroactive fill");
  assert.deepEqual(rows[1]!.generation, {
    boot: 1,
    run: rows[1]!.generation && (rows[1]!.generation as Row).run,
    conn: 2,
  });
  const subject = r.subjectRow("ops:fleet");
  assert.equal(subject.coverage, "evidence");
  assert.equal((subject.evidence as Row).from, iso(back.at));
});

test("cut (2): applied tune A→B→A closes on each change (policy_changed); B's time stays a break and A's return opens a new interval", () => {
  const r = rig();
  const A = { gloss: ["ops:fleet"] };
  const B = { gloss: ["ops:other"] };
  r.step({ cause: "tune", tune: A });
  const a1 = r.record();
  r.step({ cause: "tune", tune: B });
  r.record(); // ops:fleet is untuned under B: nothing for it
  r.record();
  r.step({ cause: "tune", tune: A });
  r.record(); // the tune step itself certified nothing; this record opens
  const fleet = r.intervals("gloss", "ops:fleet");
  assert.equal(fleet.length, 2);
  assert.equal(fleet[0]!.close_reason, "policy_changed");
  assert.equal(fleet[0]!.from, iso(a1.at));
  assert.equal(fleet[0]!.policy_version, 1);
  assert.equal(fleet[1]!.policy_version, 3);
  assert.ok(String(fleet[1]!.from) > String(fleet[0]!.closed_at));
  const other = r.intervals("gloss", "ops:other");
  assert.equal(other.length, 1);
  assert.equal(other[0]!.close_reason, "policy_changed");
  assert.equal(r.subjectRow("ops:other").tuned, false);
});

test("cut (2): two ears share one source and one subject's stream, only one tunes it: the other has no coverage for it (a union tune is not this ear's)", () => {
  const r = rig({ ears: ["gloss", "scribe"] });
  r.step({
    cause: "tune",
    tune: { gloss: ["*:ops.fleet"], scribe: ["ops:ops.other"] },
  });
  r.record({
    admissions: [{ station: "ops", stream: "ops.fleet", key: "k1" }],
  });
  r.record();
  assert.equal(r.subjectRow("ops:ops.fleet").coverage, "evidence");
  const scribe = r.page("scribe");
  assert.deepEqual(
    scribe.rows.filter((x) => x.kind === "subject").map((x) => x.subject),
    ["ops:ops.other"],
  );
  assert.equal(r.page("scribe", { subject: "ops:ops.fleet" }).rows.length, 0);
  // The same subject tracked for both, then one ear's tune drops it.
  const both = rig({ ears: ["gloss", "scribe"] });
  both.step({
    cause: "tune",
    tune: { gloss: ["ops:fleet"], scribe: ["ops:fleet"] },
  });
  both.record();
  both.step({ cause: "tune", tune: { gloss: ["ops:fleet"], scribe: [] } });
  const after = both.record();
  assert.equal(
    both.intervals("scribe", "ops:fleet")[0]!.close_reason,
    "policy_changed",
  );
  assert.equal(both.subjectRow("ops:fleet", "scribe").coverage, "unknown");
  const gloss = both.intervals("gloss", "ops:fleet");
  assert.equal(gloss.length, 1);
  assert.equal(gloss[0]!.state, "open");
  assert.equal(gloss[0]!.through, iso(after.at));
});

test("transport loss: a break for every subject closes all, the step that carried it can't reopen, and a later certified step opens a new interval", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.record();
  const gap = r.record({ breaks: [{ reason: "sequence_gap" }] });
  assert.deepEqual(
    r.intervals().map((x) => [x.subject, x.state, x.close_reason]),
    [
      ["ops:a", "closed", "sequence_gap"],
      ["ops:b", "closed", "sequence_gap"],
    ],
  );
  // Records after the loss on the same transport open nothing: only a fresh baseline does.
  r.record();
  r.record();
  assert.equal(r.intervals("gloss", "ops:a").length, 1);
  const next = r.record({ fresh: true });
  const rows = r.intervals("gloss", "ops:a");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.closed_at, iso(gap.at));
  assert.equal(rows[1]!.from, iso(next.at));
  // A loss the source ordered before the same step's baseline (a rejoin, then its
  // snapshot) is what that baseline covers.
  r.record({ breaks: [{ reason: "sequence_gap" }] });
  const both = r.record({
    breaks: [{ reason: "sequence_gap", prior: true }],
    fresh: true,
  });
  assert.equal(r.intervals("gloss", "ops:a").at(-1)!.from, iso(both.at));
  assert.equal(
    (r.page().accounting as Row & { breaks: Row }).breaks.sequence_gap,
    3,
  );
});

test("drops, limits and malformed records are ordered breaks: a live-set drop breaks only its own station:stream; a malformed or unclassified one breaks every subject", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.record();
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
  });
  assert.equal(r.intervals("gloss", "ops:a")[0]!.close_reason, "live_overflow");
  assert.equal(r.intervals("gloss", "ops:b")[0]!.state, "open");
  r.record({ breaks: [{ reason: "malformed_record" }] });
  r.record({ fresh: true });
  r.record({ breaks: [{ reason: "limit_event" }] });
  r.record({ fresh: true });
  r.record({ breaks: [{ reason: "made_up" as never }] });
  r.record({ fresh: true });
  const b = r.intervals("gloss", "ops:b");
  assert.deepEqual(
    b.map((x) => x.close_reason),
    ["malformed_record", "limit_event", "unclassified_event", null],
  );
});

test("subject binding: the first admitted key binds it; another key later closes it (subject_rebound)", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  r.record();
  r.record({ admissions: [{ station: "ops", stream: "a", key: "k1" }] });
  assert.equal(r.intervals()[0]!.state, "open");
  assert.equal(r.subjectRow("ops:a").key_bound, true);
  r.record({ admissions: [{ station: "ops", stream: "a", key: "k2" }] });
  assert.equal(r.intervals()[0]!.close_reason, "subject_rebound");
});

test("cut (2): a delayed recorder, a skipped or repeated step, and wall-clock regression or jumps each close everything", () => {
  const delayed = rig();
  delayed.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  delayed.record();
  delayed.clock.recorderAhead = 5_000; // the recorder processes a step 5 s after it was stamped
  delayed.record();
  assert.equal(delayed.intervals()[0]!.close_reason, "recorder_gap");
  delayed.clock.recorderAhead = 0;
  delayed.record();
  assert.equal(
    delayed.intervals().length,
    1,
    "missed steps need a fresh baseline",
  );
  delayed.record({ fresh: true });
  assert.equal(delayed.intervals().length, 2);

  const skipped = rig();
  skipped.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  skipped.record();
  skipped.step({ seq: 5, progress: { recSeq: 999 } });
  assert.equal(skipped.intervals()[0]!.close_reason, "recorder_gap");
  assert.equal(skipped.intervals().length, 1, "the gap step opens nothing");

  const repeated = rig();
  repeated.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  repeated.record();
  repeated.step({ seq: 2, progress: { recSeq: 999 } });
  assert.equal(repeated.intervals()[0]!.close_reason, "recorder_invariant");

  const back = rig();
  back.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const before = back.record();
  back.record({ at: before.at - 60_000 }); // wall clock went back a minute; mono went on
  assert.equal(back.intervals()[0]!.close_reason, "clock_jump");
  assert.equal(back.intervals()[0]!.through, iso(before.at));

  const jump = rig();
  jump.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const j = jump.record();
  jump.record({ at: j.at + 3_600_000, dt: 1_000 });
  assert.equal(jump.intervals()[0]!.close_reason, "clock_jump");

  const monoBack = rig();
  monoBack.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const m = monoBack.record();
  monoBack.record({ mono: m.mono - 10 });
  assert.equal(monoBack.intervals()[0]!.close_reason, "recorder_invariant");
});

test("cut (2): an abrupt end before a checkpoint closes the restored interval at the previous checkpoint's through (daemon_restart), never later", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const opened = r.record();
  const checkpointed = r.record();
  r.rec.checkpoint();
  r.record(); // progress after the checkpoint, never written: lost with the crash
  r.record();
  // No close(), no stop step: an abrupt end. A new daemon opens the same file.
  const again = rig({ path: r.path });
  assert.equal(again.rec.boot, 2);
  const rows = again.intervals();
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [
      rows[0]!.from,
      rows[0]!.through,
      rows[0]!.closed_at,
      rows[0]!.close_reason,
    ],
    [
      iso(opened.at),
      iso(checkpointed.at),
      iso(checkpointed.at),
      "daemon_restart",
    ],
  );
  assert.equal(again.subjectRow("ops:a").coverage, "unknown");
});

test("cut (2): an abrupt end just after a checkpoint keeps exactly that checkpoint's through; the restarted daemon opens only prospectively", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  r.record();
  const last = r.record();
  r.rec.checkpoint();
  const again = rig({ path: r.path });
  again.clock.at = r.clock.at + 120_000;
  again.clock.mono = 50;
  again.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const fresh = again.record();
  const rows = again.intervals();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.through, iso(last.at));
  assert.equal(rows[0]!.closed_at, iso(last.at));
  assert.equal(rows[0]!.close_reason, "daemon_restart");
  assert.deepEqual(rows[1]!.generation, {
    boot: 2,
    run: (rows[1]!.generation as Row).run,
    conn: 1,
  });
  assert.equal(rows[1]!.from, iso(fresh.at));
});

test("clean stop: closes at the observed stop with clean_stop; through stays the last certified step", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const last = r.record();
  const stop = r.step({
    cause: "stop",
    condition: { ...OK, state: "stopped", listener: "not listening" },
    breaks: [{ reason: "clean_stop" }],
  });
  r.rec.close();
  const again = rig({ path: r.path });
  const row = again.intervals()[0]!;
  assert.deepEqual(
    [row.through, row.closed_at, row.close_reason],
    [iso(last.at), iso(stop.at), "clean_stop"],
  );
});

test("durability: a failed write closes everything (durability_failed) and nothing opens until a write works, then only on a certified step", () => {
  class Flaky extends CoverageStore {
    fail = false;
    override saveIntervals(
      rows: Parameters<CoverageStore["saveIntervals"]>[0],
    ) {
      if (this.fail) throw new Error("disk full");
      super.saveIntervals(rows);
    }
    override saveCounters(c: Record<string, number>) {
      if (this.fail) throw new Error("disk full");
      super.saveCounters(c);
    }
  }
  const path = join(mkdtempSync(join(tmpdir(), "fe-cov-")), "coverage.db");
  const store = new Flaky(path, "test-daemon");
  const r = rig({ path, store });
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  r.record();
  store.fail = true;
  r.rec.checkpoint();
  assert.equal(r.rec.durable, false);
  assert.equal(r.intervals()[0]!.close_reason, "durability_failed");
  r.record();
  r.record();
  assert.equal(r.intervals().length, 1, "nothing opens while writes fail");
  assert.equal(r.page().source && (r.page().source as Row).durable, false);
  store.fail = false;
  r.rec.checkpoint();
  assert.equal(r.rec.durable, true);
  assert.equal(r.intervals().length, 1, "a working write alone opens nothing");
  r.record();
  assert.equal(r.intervals().length, 2);
  // What memory held was written back when the store recovered.
  const again = rig({ path });
  assert.equal(again.intervals().length, 2);
});

test("bounds: subjects past the cap go untracked and counted; a tracked subject is never evicted for them", () => {
  const r = rig({ bounds: { subjects: 2 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b", "ops:c"] } });
  r.record();
  const doc = r.page();
  assert.deepEqual(
    doc.rows.filter((x) => x.kind === "subject").map((x) => x.subject),
    ["ops:a", "ops:b"],
  );
  assert.equal((doc.accounting as Row).not_tracked, 1);
  assert.equal((doc.bounds as Row).subjects, 2);
  // A wildcard admission past the cap: also untracked, the two kept.
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b", "*:x"] } });
  r.record({ admissions: [{ station: "s1", stream: "x", key: "k" }] });
  assert.equal(r.page().rows.filter((x) => x.kind === "subject").length, 2);
  assert.equal((r.page().accounting as Row).not_tracked, 2);
  // A name past the bound is never tracked.
  const long = rig();
  long.step({ cause: "tune", tune: { gloss: [`ops:${"s".repeat(200)}`] } });
  assert.equal((long.page().accounting as Row).not_tracked, 1);
  assert.equal(long.page().rows.length, 0);
});

test("bounds: rows per subject (its open row counted) drop the oldest closed first, and the subject says so (dropped, truncated, retained_from)", () => {
  const r = rig({ bounds: { perSubject: 3 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const closes: number[] = [];
  for (let i = 0; i < 5; i++) {
    r.record({ fresh: true });
    closes.push(r.record({ breaks: [{ reason: "sequence_gap" }] }).at);
  }
  r.record({ fresh: true });
  const rows = r.intervals();
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((x) => x.state === "open").length, 1);
  const s = r.subjectRow("ops:a");
  assert.equal(s.dropped_intervals, 3);
  assert.equal(s.truncated, true);
  assert.equal(s.retained_from, iso(closes[2]!));
  assert.equal((r.page().bounds as Row).rows_per_subject, 3);
});

test("bounds: the global row budget (subject markers and open rows counted) drops the oldest closed anywhere, against that subject's own accounting", () => {
  const r = rig({ bounds: { global: 6 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.record();
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
  });
  r.record();
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "b" }],
  });
  r.record();
  // 2 markers + a(closed, open) + b(closed, open) = 6: at the budget.
  assert.equal((r.page().accounting as Row).rows, 6);
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "b" }],
  });
  r.record();
  const acc = r.page().accounting as Row;
  assert.ok(Number(acc.rows) <= 6);
  assert.equal(r.subjectRow("ops:a").dropped_intervals, 1);
  assert.equal(r.subjectRow("ops:a").truncated, true);
  assert.equal(r.subjectRow("ops:b").dropped_intervals, 0);
});

test("bounds: the byte budget counts every row's stored JSON, and past it the oldest closed row goes; with none to give, nothing opens", () => {
  const r = rig({ bounds: { bytes: 900 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  for (let i = 0; i < 6; i++) {
    r.record({ fresh: true });
    r.record({ breaks: [{ reason: "sequence_gap" }] });
  }
  const acc = r.page().accounting as Row;
  assert.ok(Number(acc.bytes) <= 900, String(acc.bytes));
  assert.ok(Number(r.subjectRow("ops:a").dropped_intervals) > 0);
  assert.equal((r.page().bounds as Row).bytes, 900);
  const tight = rig({ bounds: { bytes: 160 } });
  tight.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  tight.record();
  assert.equal(tight.intervals().length, 0);
  assert.ok(Number((tight.page().accounting as Row).bytes) <= 160);
});

test("bounds: retention drops intervals that ended before the horizon and trims an open interval's start to it, never keeping the ancient start", () => {
  const day = 24 * 60 * 60 * 1_000;
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  const start = r.record();
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
  });
  // ops:b stays open for 8 days of records; ops:a's closed interval ages out.
  for (let i = 0; i < 8; i++) r.record({ dt: day });
  const doc = r.page();
  const T = Date.parse(String(doc.cut.T));
  const b = r.intervals("gloss", "ops:b")[0]!;
  assert.equal(b.state, "open");
  assert.equal(b.from_trimmed, true);
  assert.equal(b.from, iso(T - 7 * day));
  assert.equal(b.duration_ms, null);
  assert.ok(Date.parse(String(b.from)) > start.at);
  const a = r.intervals("gloss", "ops:a");
  assert.equal(a.filter((x) => x.state === "closed").length, 0);
  assert.equal(r.subjectRow("ops:a").dropped_intervals, 1);
  assert.equal(r.subjectRow("ops:b").retained_from, iso(T - 7 * day));
  assert.equal((doc.accounting as Row).retention_dropped, 1);
  assert.equal((doc.bounds as Row).retention_s, 7 * 24 * 60 * 60);
});

test("cut (3): every page of one export comes from one captured view at cut T; a change in the same generation never splices into it", () => {
  const r = rig({ bounds: { perSubject: 400, global: 1_000 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  for (let i = 0; i < 300; i++) {
    r.record();
    r.record({
      breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
    });
  }
  r.record();
  const first = r.page();
  assert.equal(first.rows.length, 128);
  const total = Number(first.page.total);
  assert.ok(total > 256);
  // Same generation, things change: ops:b closes and reopens, ops:a gets a new interval.
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "b" }],
  });
  r.record();
  const pages = [first];
  for (let next = first.page.next; next !== undefined; ) {
    const p = r.page("gloss", { cursor: String(next) });
    assert.deepEqual(p.cut, first.cut, "one cut T for every page");
    pages.push(p);
    next = p.page.next;
  }
  const all = pages.flatMap((p) => p.rows);
  assert.equal(all.length, total);
  const b = all.filter((x) => x.kind === "interval" && x.subject === "ops:b");
  assert.equal(b.length, 1, "ops:b's later close is not in this view");
  assert.equal(b[0]!.state, "open");
  // A fresh capture sees the change.
  const fresh = r.page();
  assert.notDeepEqual(fresh.cut, first.cut);
  assert.ok(Number(fresh.page.total) > total);
});

test("cut (3): a page after the source generation or the applied tune moved is refused; so are an expired view, a restart, a malformed or foreign cursor", () => {
  const r = rig({ ears: ["gloss", "scribe"], bounds: { pageRows: 2 } });
  r.step({
    cause: "tune",
    tune: { gloss: ["ops:a", "ops:b"], scribe: ["ops:a"] },
  });
  r.record();
  const first = r.page();
  const cursor = String(first.page.next);
  // A reconnect: a new connection generation.
  r.step({
    cause: "close",
    condition: { ...OK, state: "backoff", listener: "not listening" },
  });
  r.step({ cause: "connect", condition: { ...OK, conn: 2, landed: false } });
  r.record({ condition: { ...OK, conn: 2 } });
  const refused = r.rec.exportPage({ ear: "gloss", cursor });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.reason, "generation_changed");

  const tuned = r.page();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"], scribe: ["ops:a"] } });
  const afterTune = r.rec.exportPage({
    ear: "gloss",
    cursor: String(tuned.page.next),
  });
  assert.equal(!afterTune.ok && afterTune.reason, "generation_changed");

  const fresh = r.page();
  r.clock.mono += 61_000;
  const expired = r.rec.exportPage({
    ear: "gloss",
    cursor: String(fresh.page.next),
  });
  assert.equal(!expired.ok && expired.reason, "view_expired");

  const kept = r.page();
  const other = r.rec.exportPage({
    ear: "scribe",
    cursor: String(kept.page.next),
  });
  assert.equal(!other.ok && other.reason, "cursor_mismatch");
  const forged = String(kept.page.next).replace(
    /:[0-9a-f]{12}$/u,
    ":000000000000",
  );
  const bad = r.rec.exportPage({ ear: "gloss", cursor: forged });
  assert.equal(!bad.ok && bad.reason, "cursor_mismatch");
  const junk = r.rec.exportPage({ ear: "gloss", cursor: "../../etc" });
  assert.equal(!junk.ok && junk.reason, "cursor_malformed");

  const restarted = rig({
    path: r.path,
    ears: ["gloss", "scribe"],
    bounds: { pageRows: 2 },
  });
  const gone = restarted.rec.exportPage({
    ear: "gloss",
    cursor: String(kept.page.next),
  });
  assert.equal(!gone.ok && gone.reason, "view_expired");
});

test("export: coverage-export/0 states its bounds, cut, source contract and accounting; names only, a run as a short tag; never a key or a run id", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["*:fleet"] } });
  r.record({
    admissions: [{ station: "ops", stream: "fleet", key: "f6eecf2f43082a97" }],
    condition: { ...OK, run: "0123456789abcdef0123456789abcdef" },
  });
  const doc = r.page();
  assert.equal(doc.kind, "coverage-export/0");
  assert.deepEqual(doc.vocabulary, ["evidence", "unknown"]);
  assert.equal(doc.signal_accounting, "none");
  assert.deepEqual(doc.bounds, {
    subjects: 64,
    rows_per_subject: 128,
    retention_s: 604_800,
    rows: 8_192,
    bytes: 4_194_304,
    page_rows: 128,
    views: 4,
    view_ttl_s: 60,
  });
  const text = JSON.stringify(doc);
  assert.ok(!text.includes("f6eecf2f43082a97"));
  assert.ok(!text.includes("0123456789abcdef"));
  assert.match(
    String((doc.source as Row & { generation: Row }).generation.run),
    /^run:[0-9a-f]{8}$/u,
  );
  assert.equal((doc.source as Row).contract, "host-daemon/1");
  const subject = doc.rows[0]!;
  assert.deepEqual(Object.keys(subject).sort(), [
    "coverage",
    "dropped_intervals",
    "evidence",
    "key_bound",
    "kind",
    "retained_from",
    "subject",
    "tracked_since",
    "truncated",
    "tuned",
  ]);
  assert.ok(String((subject.evidence as Row).through) <= String(doc.cut.T));
});

test("vocabulary: an item admitted and gone between two polls leaves evidence of observation only; no export anywhere says quiet", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.record();
  const poll1 = JSON.stringify(r.page());
  r.record({ admissions: [{ station: "ops", stream: "a", key: "k" }] });
  r.record({ dt: 600_000 }); // the item's whole life passes between polls
  const poll2 = r.page();
  for (const text of [poll1, JSON.stringify(poll2)]) {
    assert.ok(!/quiet/iu.test(text), text);
  }
  for (const row of poll2.rows.filter((x) => x.kind === "subject")) {
    assert.ok(["evidence", "unknown"].includes(String(row.coverage)));
  }
  assert.equal(poll2.signal_accounting, "none");
});

test("the embedded source is unproven: it states its tune, and nothing opens however healthy its steps look", () => {
  const r = rig({ contract: "unproven" });
  r.step({
    cause: "tune",
    tune: { gloss: ["ops:a"] },
    condition: { ...OK, source: "embedded" },
  });
  r.record({ condition: { ...OK, source: "embedded" } });
  r.record({ condition: { ...OK, source: "embedded" } });
  const doc = r.page();
  assert.equal((doc.source as Row).contract, "unproven");
  assert.equal(r.intervals().length, 0);
  const s = r.subjectRow("ops:a");
  assert.equal(s.coverage, "unknown");
  assert.equal(s.unknown_reason, "source_unproven");
});

test("withheld names: an identity-shaped station or stream is left out of the view and counted", () => {
  const path = join(mkdtempSync(join(tmpdir(), "fe-cov-")), "coverage.db");
  const rec = new CoverageRecorder({
    store: new CoverageStore(path, "test-daemon"),
    contract: "host-daemon/1",
    ears: ["gloss"],
    withhold: (name) => /[0-9a-f]{16}/u.test(name),
  });
  rec.step({
    seq: 1,
    at: T0,
    mono: performance.now(),
    cause: "tune",
    condition: OK,
    breaks: [],
    admissions: [],
    tune: { gloss: ["ops:a", "f6eecf2f43082a97:b"] },
  });
  const r = rec.exportPage({ ear: "gloss" });
  assert.ok(r.ok);
  const doc = r.ok
    ? (r.doc as Row & { rows: Row[]; accounting: Row })
    : undefined!;
  assert.deepEqual(
    doc.rows.map((x) => x.subject),
    ["ops:a"],
  );
  assert.equal(doc.accounting.withheld_subjects, 1);
});

test("baseline ruling (2), the recorder's rule: a baseline seen on one connection doesn't carry to the next, however healthy its words read", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  r.record(); // connection 1's baseline
  r.step({
    cause: "close",
    condition: { ...OK, state: "backoff", listener: "not listening" },
  });
  // Connection 2 reads healthy, snapshot word "complete" and all, but brings no baseline.
  r.record({ condition: { ...OK, conn: 2 } });
  r.record({ condition: { ...OK, conn: 2 } });
  assert.equal(r.intervals().length, 1);
  assert.equal(r.subjectRow("ops:a").unknown_reason, "awaiting_baseline");
  // Another run on the same connection: the same.
  const other = rig();
  other.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  other.record();
  other.step({ condition: { ...OK, run: "run-b", landed: false } });
  other.record({ condition: { ...OK, run: "run-b" } });
  assert.deepEqual(
    other.intervals().map((x) => [x.state, x.close_reason]),
    [["closed", "awaiting_landing"]],
  );
  // Only that connection's own baseline opens it.
  const own = r.record({ condition: { ...OK, conn: 2 }, fresh: true });
  assert.equal(r.intervals().at(-1)!.from, iso(own.at));
});

// 🌫's review 6100583167 at 6776980.

test("F2: a one-second backwards wall step (under the skew tolerance) closes the interval; no export ever shows from after through", () => {
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  const opened = r.record();
  r.record({ at: opened.at - 1_000, dt: 10 });
  const rows = r.intervals();
  for (const row of rows) {
    assert.ok(String(row.from) <= String(row.through), JSON.stringify(row));
  }
  assert.equal(rows[0]!.state, "closed");
  assert.equal(rows[0]!.close_reason, "clock_jump");
  assert.equal(rows[0]!.through, iso(opened.at));
  assert.equal(r.subjectRow("ops:a").coverage, "unknown");
});

test("F2: an open interval whose last certified step is past the horizon is not evidence, and never exports from after through", () => {
  const day = 24 * 60 * 60 * 1_000;
  const r = rig();
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  r.record();
  r.step({ dt: 8 * day }); // healthy words, nothing processed, for 8 days
  const doc = r.page();
  for (const row of doc.rows.filter((x) => x.kind === "interval")) {
    assert.ok(String(row.from) <= String(row.through), JSON.stringify(row));
  }
  assert.equal(r.subjectRow("ops:a").coverage, "unknown");
});

test("F3: a connection-generation change refuses the old view's cursor at once, before the new connection is healthy", () => {
  const r = rig({ bounds: { pageRows: 1 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.record();
  const first = r.page();
  const cursor = String(first.page.next);
  const same = r.rec.exportPage({ ear: "gloss", cursor });
  assert.ok(same.ok, "same generation: served");
  const view2 = r.page();
  r.step({
    cause: "close",
    condition: { ...OK, state: "backoff", listener: "not listening" },
  });
  r.step({ cause: "connect", condition: { ...OK, conn: 2, landed: false } });
  const refused = r.rec.exportPage({
    ear: "gloss",
    cursor: String(view2.page.next),
  });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.reason, "generation_changed");
  const fresh = r.page();
  assert.equal(
    ((fresh.source as Row).generation as Row).conn,
    2,
    "the export names the observed connection, healthy or not",
  );
});

test("accounting: byte caches follow every stored change (key binding, drops); a restart recomputing from the file agrees", () => {
  const r = rig({ bounds: { perSubject: 2 } });
  r.step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  r.record();
  r.record({
    admissions: [{ station: "ops", stream: "a", key: "f6eecf2f43082a97" }],
  });
  for (let i = 0; i < 3; i++) {
    r.record({
      breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
    });
    r.record();
  }
  r.step({
    cause: "stop",
    condition: { ...OK, state: "stopped", listener: "not listening" },
    breaks: [{ reason: "clean_stop" }],
  });
  r.rec.checkpoint();
  const before = (r.page().accounting as Row).bytes;
  r.rec.close();
  const again = rig({ path: r.path, bounds: { perSubject: 2 } });
  assert.equal((again.page().accounting as Row).bytes, before);
});

test("accounting: after the store recovers, the file matches memory again, deletions included", () => {
  class Flaky extends CoverageStore {
    fail = false;
    override saveIntervals(
      rows: Parameters<CoverageStore["saveIntervals"]>[0],
    ) {
      if (this.fail) throw new Error("disk full");
      super.saveIntervals(rows);
    }
    override saveCounters(c: Record<string, number>) {
      if (this.fail) throw new Error("disk full");
      super.saveCounters(c);
    }
    override deleteIntervals(ids: readonly number[]) {
      if (this.fail) throw new Error("disk full");
      super.deleteIntervals(ids);
    }
  }
  const day = 24 * 60 * 60 * 1_000;
  const path = join(mkdtempSync(join(tmpdir(), "fe-cov-")), "coverage.db");
  const store = new Flaky(path, "test-daemon");
  const r = rig({ path, store });
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.record();
  r.record({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
  });
  store.fail = true;
  r.rec.checkpoint();
  r.step({ dt: 8 * day }); // the horizon passes ops:a's closed interval while writes fail
  r.rec.checkpoint(); // retention drops it in memory; its delete can't be written
  store.fail = false;
  r.rec.checkpoint(); // recovery
  assert.equal(r.rec.durable, true);
  const held = r.page().rows.filter((x) => x.kind === "interval").length;
  const db = new DatabaseSync(path);
  const onDisk = (
    db.prepare("SELECT COUNT(*) AS n FROM intervals").get() as { n: number }
  ).n;
  db.close();
  assert.equal(onDisk, held);
});
