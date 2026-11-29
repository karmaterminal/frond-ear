// frond-ear#158: the coverage store's three residuals from 🌫's review of #156 (review
// 6100735991). Each pins the accounting or the bound exactly as stated, at a tight byte cap
// measured from the same rig, so that row sizes match to the byte. Fixtures only: temp files,
// a fake socket and fake time, never a live daemon, its state directory or the host socket.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  type CoverageBounds,
  type CoverageCondition,
  type CoverageStep,
  CoverageRecorder,
  CoverageStore,
} from "../src/canticle/coverage.ts";
import { RecordClient } from "../src/canticle/record-client.ts";
import { RECORD_V } from "../src/canticle/records.ts";
import { StructuredLogger } from "../src/logger.ts";
import { FakeClock, FakeTimers } from "./helpers.ts";

type Row = Record<string, unknown>;
type Doc = Row & { rows: Row[]; accounting: Row & { breaks: Row } };
const OWNER = "test-daemon";
const dbPath = () =>
  join(mkdtempSync(join(tmpdir(), "fe-cov158-")), "coverage.db");

/** What the file holds: interval ids and reasons, subjects' drop marks, and the counters. */
function disk(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  const intervals = db
    .prepare("SELECT id, subject, reason FROM intervals ORDER BY id")
    .all() as Array<{ id: number; subject: number; reason: string | null }>;
  const subjects = db
    .prepare("SELECT id, dropped FROM subjects ORDER BY id")
    .all() as Array<{ id: number; dropped: number }>;
  const counters = db
    .prepare("SELECT v FROM meta WHERE k = 'counters'")
    .get() as { v: string } | undefined;
  db.close();
  return {
    intervals,
    subjects,
    counters: (counters === undefined ? {} : JSON.parse(counters.v)) as Record<
      string,
      number
    >,
  };
}

const page = (rec: CoverageRecorder, ear: string): Doc => {
  const r = rec.exportPage({ ear });
  if (!r.ok) throw new Error(r.text);
  return r.doc as Doc;
};
const intervalsOf = (doc: Doc) => doc.rows.filter((x) => x.kind === "interval");

// ---- a real record v1 client on a fake socket, its steps into a recorder

class FakeSock extends EventEmitter {
  setEncoding(): this {
    return this;
  }
  write(): boolean {
    return true;
  }
  destroy(): this {
    return this;
  }
}

const RUN = "a1b2";
const rec = (type: string, recSeq: number, extra: Row = {}): Row => ({
  v: RECORD_V,
  type,
  rec_seq: recSeq,
  run: RUN,
  ...extra,
});

/**
 * Two tuned subjects through RecordClient: connect, hello, landing, a complete empty join
 * snapshot at 10 and a health record at 11, so both open on contiguous records.
 */
function clientRig(bounds: Partial<CoverageBounds> = {}) {
  const clock = new FakeClock(1_790_000_000_000);
  const timers = new FakeTimers(clock);
  const mono = () => clock.now() - 1_789_999_990_000;
  const sock = new FakeSock();
  const path = dbPath();
  const store = new CoverageStore(path, OWNER);
  const recorder = new CoverageRecorder({
    store,
    contract: "host-daemon/1",
    ears: ["g"],
    bounds,
    monotonic: mono,
    now: () => clock.now(),
  });
  const client = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune: { g: ["ops:a", "ops:b"] },
    logger: new StructuredLogger(() => {}),
    clock,
    timers,
    monotonic: mono,
    connect: () => sock as unknown as Socket,
  });
  const steps: CoverageStep[] = [];
  client.setCoverageHooks({
    step(s) {
      steps.push(s);
      recorder.step(s);
    },
  });
  const send = (r: Row) => {
    clock.advance(10);
    sock.emit("data", `${JSON.stringify(r)}\n`);
  };
  const health = (recSeq: number) =>
    send(rec("health", recSeq, { last_datagram_at: clock.now(), reasons: [] }));
  client.start();
  clock.advance(10);
  sock.emit("connect");
  send(rec("hello", 1, { join_snapshot: true }));
  send(rec("landing_state", 10, { mute: null, breaker: "closed" }));
  send(rec("snapshot_end", 10, { watermark: 10, count: 0, truncated: false }));
  health(11);
  return { clock, path, store, recorder, client, steps, health };
}

test("P3: the checkpoint that enforces the byte cap persists that pass's aggregate counters; an immediate reopen reads them (real RecordClient)", () => {
  const probe = clientRig();
  const cap = Number(page(probe.recorder, "g").accounting.bytes);
  assert.equal(intervalsOf(page(probe.recorder, "g")).length, 2);
  probe.client.stop();
  probe.recorder.close();

  const r = clientRig({ bytes: cap });
  assert.equal(Number(page(r.recorder, "g").accounting.bytes), cap);
  for (let seq = 12; seq <= 100; seq++) r.health(seq);
  const last = r.steps.at(-1)!;
  assert.equal(last.progress?.recSeq, 100, "contiguous records, in order");
  assert.equal(last.condition.health, "ok");
  // The rows grew with rec_seq 100; this checkpoint re-accounts them and holds the cap.
  r.recorder.checkpoint();
  const before = page(r.recorder, "g");
  assert.ok(Number(before.accounting.bytes) <= cap);
  assert.equal(before.accounting.breaks.limit_event, 1);
  assert.equal(before.accounting.dropped_intervals, 1);
  const file = disk(r.path);
  assert.equal(
    file.counters.break_limit_event,
    1,
    "written by that checkpoint",
  );
  assert.equal(file.counters.closed_limit_event, 1);
  assert.equal(file.counters.dropped_intervals, 1);
  // An abrupt end right after it: only the store goes, before any later checkpoint.
  r.store.close();
  const again = new CoverageRecorder({
    store: new CoverageStore(r.path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    monotonic: () => 0,
    now: () => r.clock.now(),
  });
  const after = page(again, "g");
  assert.equal(
    after.accounting.breaks.limit_event,
    before.accounting.breaks.limit_event,
  );
  assert.equal(
    after.accounting.dropped_intervals,
    before.accounting.dropped_intervals,
  );
  const a = after.rows.find(
    (x) => x.kind === "subject" && x.subject === "ops:a",
  );
  assert.equal(a?.dropped_intervals, 1, "the subject's own mark survives too");
  assert.equal(a?.truncated, true);
  again.close();
});

test("trimming an open interval through the real RecordClient: trimmed at the cut, written, still evidence with no duration", () => {
  const r = clientRig({ retentionMs: 1_000 });
  const fresh = intervalsOf(page(r.recorder, "g"));
  assert.equal(fresh.length, 2);
  assert.equal(fresh[0]!.from_trimmed, false);
  r.clock.advance(1_500);
  r.health(12);
  const doc = page(r.recorder, "g");
  const T = Date.parse(String((doc.cut as Row).T));
  for (const s of doc.rows.filter((x) => x.kind === "subject"))
    assert.equal(s.coverage, "evidence");
  const open = intervalsOf(doc);
  assert.equal(open.length, 2);
  for (const i of open) {
    assert.equal(i.state, "open");
    assert.equal(i.from_trimmed, true);
    assert.equal(i.duration_ms, null);
    assert.equal(Date.parse(String(i.from)), T - 1_000);
    assert.equal(Date.parse(String(i.through)), T);
    assert.equal(i.through_rec_seq, 12);
  }
  const db = new DatabaseSync(r.path, { readOnly: true });
  const rows = db
    .prepare("SELECT from_at, trimmed FROM intervals ORDER BY id")
    .all() as Array<{ from_at: number; trimmed: number }>;
  db.close();
  assert.deepEqual(
    rows.map((x) => [x.from_at, x.trimmed]),
    [
      [T - 1_000, 1],
      [T - 1_000, 1],
    ],
    "the trim is written when it is made",
  );
  r.client.stop();
  r.recorder.close();
});

// ---- synthetic ordered steps: the store's failure and restart paths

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

class Flaky extends CoverageStore {
  fail = false;
  override saveCounters(c: Record<string, number>): void {
    if (this.fail) throw new Error("disk full");
    super.saveCounters(c);
  }
}

/** Two tuned subjects, both opened on one certified step. Integer times: sizes repeat. */
function stepRig(
  bounds: Partial<CoverageBounds> = {},
  path = dbPath(),
  store: CoverageStore = new CoverageStore(path, OWNER),
) {
  let at = 1_790_000_000_000;
  let mono = 10_000;
  let seq = 0;
  const recorder = new CoverageRecorder({
    store,
    contract: "host-daemon/1",
    ears: ["g"],
    bounds,
    now: () => at,
    monotonic: () => mono,
  });
  const step = (extra: Partial<CoverageStep> = {}) => {
    at += 1_000;
    mono += 1_000;
    recorder.step({
      seq: ++seq,
      at,
      mono,
      cause: "line",
      condition: OK,
      breaks: [],
      admissions: [],
      ...extra,
    });
  };
  const prime = () => {
    step({ cause: "tune", tune: { g: ["ops:a", "ops:b"] } });
    step({ progress: { recSeq: 1 }, baseline: true });
  };
  return { path, store, recorder, step, prime };
}

/** The accounted bytes of two subject markers and their two freshly opened rows. */
function measured(): number {
  const p = stepRig();
  p.prime();
  const doc = page(p.recorder, "g");
  assert.equal(intervalsOf(doc).length, 2);
  p.recorder.close();
  return Number(doc.accounting.bytes);
}

test("recovery: the store is durable again only once the file holds exactly what memory does, bound-enforced deletions included", () => {
  const cap = measured();
  for (const bytes of [cap, 4 * 1024 * 1024]) {
    const path = dbPath();
    const store = new Flaky(path, OWNER);
    const r = stepRig({ bytes }, path, store);
    r.prime();
    store.fail = true;
    r.recorder.checkpoint();
    assert.equal(r.recorder.durable, false);
    // durability_failed closes both rows, and a closed row is longer than the open one.
    const failing = page(r.recorder, "g");
    assert.ok(
      Number(failing.accounting.bytes) <= bytes,
      `while writes fail, memory stays in the bound: ${String(failing.accounting.bytes)} > ${bytes}`,
    );
    store.fail = false;
    r.recorder.checkpoint();
    assert.equal(r.recorder.durable, true);
    const held = intervalsOf(page(r.recorder, "g"));
    const file = disk(path);
    assert.equal(
      file.intervals.length,
      held.length,
      `bytes ${bytes}: the file holds what memory does`,
    );
    assert.deepEqual(
      file.subjects.map((s) => s.dropped),
      page(r.recorder, "g")
        .rows.filter((x) => x.kind === "subject")
        .map((x) => x.dropped_intervals),
    );
    if (bytes === cap) assert.equal(held.length, 1, "the tight cap drops one");
    else assert.equal(held.length, 2, "positive control: nothing to drop");
    // A restart reads back the same rows; nothing discarded comes back.
    r.store.close();
    const again = stepRig({ bytes }, path);
    assert.equal(intervalsOf(page(again.recorder, "g")).length, held.length);
    again.recorder.close();
  }
});

test("restart: closing the rows left open holds the byte cap before anything is exported, and the file agrees", () => {
  const cap = measured();
  const r = stepRig({ bytes: cap });
  r.prime();
  assert.equal(Number(page(r.recorder, "g").accounting.bytes), cap);
  r.store.close(); // an abrupt end: no checkpoint, no stop step
  const again = stepRig({ bytes: cap }, r.path);
  const doc = page(again.recorder, "g");
  assert.ok(
    Number(doc.accounting.bytes) <= cap,
    `${String(doc.accounting.bytes)} > ${cap}`,
  );
  const held = intervalsOf(doc);
  assert.equal(held.length, 1, "the oldest closed row gave way");
  assert.equal(held[0]!.close_reason, "daemon_restart");
  const dropped = doc.rows
    .filter((x) => x.kind === "subject")
    .reduce((n, x) => n + Number(x.dropped_intervals), 0);
  assert.equal(dropped, 1, "counted against its own subject");
  assert.equal(doc.accounting.dropped_intervals, 1);
  const file = disk(r.path);
  assert.equal(file.intervals.length, 1, "the file agrees at once");
  assert.equal(file.counters.break_daemon_restart, 2);
  assert.equal(file.counters.dropped_intervals, 1);
  again.recorder.close();
  // Positive control: under a roomy cap both restored rows stay.
  const roomy = stepRig();
  roomy.prime();
  roomy.store.close();
  const back = stepRig({}, roomy.path);
  assert.equal(intervalsOf(page(back.recorder, "g")).length, 2);
  back.recorder.close();
});

test("a write that fails while making room for an opening interval stops it opening: no evidence while the store is not durable", () => {
  class FailingDelete extends CoverageStore {
    fail = false;
    override deleteIntervals(ids: readonly number[]): void {
      if (this.fail) throw new Error("disk full");
      super.deleteIntervals(ids);
    }
  }
  const path = dbPath();
  const store = new FailingDelete(path, OWNER);
  const r = stepRig({ perSubject: 1 }, path, store);
  r.step({ cause: "tune", tune: { g: ["ops:a"] } });
  r.step({ progress: { recSeq: 1 }, baseline: true });
  r.step({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
  });
  // Reopening needs room: the closed row must go first, and its delete fails.
  store.fail = true;
  r.step({ progress: { recSeq: 3 } });
  assert.equal(r.recorder.durable, false);
  const doc = page(r.recorder, "g");
  assert.equal((doc.source as Row).durable, false);
  const subject = doc.rows.find((x) => x.kind === "subject")!;
  assert.equal(subject.coverage, "unknown");
  assert.equal(subject.unknown_reason, "durability_failed");
  assert.equal(
    intervalsOf(doc).filter((x) => x.state === "open").length,
    0,
    "nothing opens until a write works",
  );
  // Positive control: when the delete works, the same step opens.
  const okPath = dbPath();
  const ok = stepRig({ perSubject: 1 }, okPath);
  ok.step({ cause: "tune", tune: { g: ["ops:a"] } });
  ok.step({ progress: { recSeq: 1 }, baseline: true });
  ok.step({
    breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
  });
  ok.step({ progress: { recSeq: 3 } });
  assert.equal(
    intervalsOf(page(ok.recorder, "g")).filter((x) => x.state === "open")
      .length,
    1,
  );
  ok.recorder.close();
});
