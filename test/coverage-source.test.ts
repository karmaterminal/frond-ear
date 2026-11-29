// frond-ear#150 slice 0: the record v1 client's ordered coverage steps, from inside its own
// processing, and what the recorder makes of them. A fake socket feeds real record lines;
// fixtures only, never a live daemon or the host socket.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  type CoverageStep,
  CoverageRecorder,
  CoverageStore,
  listenerWord,
} from "../src/canticle/coverage.ts";
import { RecordClient } from "../src/canticle/record-client.ts";
import { RECORD_V, RecordConsumer } from "../src/canticle/records.ts";
import { GuardedEmbedded } from "../src/canticle/source.ts";
import { StructuredLogger } from "../src/logger.ts";
import { FakeClock, FakeTimers } from "./helpers.ts";

const logger = new StructuredLogger(() => {});
const RUN = "a1b2";
type R = Record<string, unknown>;
type Row = Record<string, unknown>;

class FakeSock extends EventEmitter {
  written: string[] = [];
  destroyed = false;
  setEncoding(): this {
    return this;
  }
  write(text: string): boolean {
    this.written.push(text);
    return true;
  }
  /** As net.Socket: our own destroy() closes on a later tick. */
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      process.nextTick(() => this.emit("close"));
    }
    return this;
  }
  /** The host daemon hangs up: the close arrives now. */
  hangUp(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

const R = (type: string, recSeq: number, extra: R = {}, run = RUN): R => ({
  v: RECORD_V,
  type,
  rec_seq: recSeq,
  run,
  ...extra,
});

function frame(
  recSeq: number,
  item: number,
  now: number,
  stream = "ops.fleet",
): R {
  return R("frame", recSeq, {
    frame: {
      key_id: "f6eecf2f43082a97",
      epoch: 7,
      stream_id: 1,
      seq: item,
      kind: "item",
      sha256: "00",
      bytes: 100,
    },
    idem: `canticle:f6eecf2f43082a97:7:1:${item}:${stream}`,
    station: { name: "ops", principal: null },
    stream,
    class: "advisory",
    scope: "lan",
    hop: 0,
    times: {
      issued_at: now - 1_000,
      expires_at: now + 60_000,
      heard_at: now,
      local_expiry_at: now + 60_000,
      age_ms: 1_000,
    },
    admission: "verified",
    disposition: "surface",
    dedup: "first",
    versions: { manifest_sha256: "00", manifest_label: "test" },
    body: { ctype: 1, text: `item ${item}`, size: 6 },
  });
}
const landing = (recSeq: number, extra: R = {}) =>
  R("landing_state", recSeq, { mute: null, breaker: "closed", ...extra });
const health = (recSeq: number, at: number) =>
  R("health", recSeq, { last_datagram_at: at, reasons: [] });
const snapEnd = (w: number) =>
  R("snapshot_end", w, { watermark: w, count: 0, truncated: false });

/** A record client on fake sockets and fake time, its steps into a recorder (and a log). */
function rig(tune: Record<string, string[]> = { gloss: ["ops:ops.fleet"] }) {
  const clock = new FakeClock(1_790_000_000_000);
  const timers = new FakeTimers(clock);
  // One clock: monotonic time is wall time here, so fake timers move both together.
  const mono = () => clock.now() - 1_789_999_990_000;
  const sockets: FakeSock[] = [];
  const client = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune,
    logger,
    clock,
    timers,
    monotonic: mono,
    connect: () => {
      const s = new FakeSock();
      sockets.push(s);
      return s as unknown as Socket;
    },
  });
  const path = join(mkdtempSync(join(tmpdir(), "fe-covsrc-")), "coverage.db");
  const recorder = new CoverageRecorder({
    store: new CoverageStore(path, "test-daemon"),
    contract: client.coverageContract,
    ears: Object.keys(tune),
    monotonic: mono,
    now: () => clock.now(),
  });
  const steps: CoverageStep[] = [];
  /** What status() and the guide's word said at the very moment of each step. */
  const seen: Array<{ state: string; listener: string }> = [];
  client.setCoverageHooks({
    step(s) {
      steps.push(s);
      seen.push({
        state: (client.status() as { state: string }).state,
        listener: listenerWord(client.guideView(Object.keys(tune)[0]!)),
      });
      recorder.step(s);
    },
  });
  const advance = (ms: number) => clock.advance(ms);
  const sock = () => sockets.at(-1)!;
  const send = (...recs: R[]) => {
    for (const r of recs) {
      advance(10);
      sock().emit("data", `${JSON.stringify(r)}\n`);
    }
  };
  const connect = () => {
    advance(10);
    sock().emit("connect");
  };
  const page = (ear = Object.keys(tune)[0]!) => {
    const r = recorder.exportPage({ ear });
    if (!r.ok) throw new Error(r.text);
    return r.doc as Row & { rows: Row[] };
  };
  const intervals = (ear?: string) =>
    page(ear).rows.filter((x) => x.kind === "interval");
  return {
    client,
    recorder,
    steps,
    seen,
    clock,
    timers,
    advance,
    sock,
    send,
    connect,
    page,
    intervals,
    sockets,
    path,
  };
}

/** Connect, bootstrap, a complete empty join snapshot at W, then a health record: healthy. */
function joinHealthy(r: ReturnType<typeof rig>, base = 10): number {
  r.connect();
  r.send(R("hello", 1, { join_snapshot: true }), landing(base), snapEnd(base));
  r.send(health(base + 1, r.clock.now()));
  return base + 1;
}

test("slice 0: steps are ordered and contiguous, the applied tune comes first, and every step's words are what status() and the guide said at that moment", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  r.sock().hangUp();
  r.timers.advance(40_000);
  seq = joinHealthy(r, 20);
  r.client.stop();
  assert.deepEqual(
    r.steps.map((s) => s.seq),
    r.steps.map((_, i) => i + 1),
  );
  assert.equal(r.steps[0]!.cause, "tune");
  assert.deepEqual(r.steps[0]!.tune, { gloss: ["ops:ops.fleet"] });
  assert.deepEqual(
    [...new Set(r.steps.map((s) => s.cause))],
    ["tune", "attempt", "connect", "line", "close", "stop"],
  );
  for (const [i, s] of r.steps.entries()) {
    assert.equal(s.condition.state, r.seen[i]!.state, `step ${s.seq} state`);
    assert.equal(
      s.condition.listener,
      r.seen[i]!.listener,
      `step ${s.seq} listener`,
    );
  }
  const stop = r.steps.at(-1)!;
  assert.deepEqual(stop.breaks, [{ reason: "clean_stop" }]);
  assert.equal(stop.condition.state, "stopped");
  assert.deepEqual(
    r.steps.filter((s) => s.cause === "connect").map((s) => s.condition.conn),
    [1, 2],
  );
});

test("connected-before-landing: a connected socket opens nothing until bootstrap, landing, a complete snapshot and a heard datagram", () => {
  const r = rig();
  r.client.start();
  r.connect();
  assert.equal(r.steps.at(-1)!.condition.state, "connected");
  assert.equal(r.steps.at(-1)!.condition.landed, false);
  r.send(R("hello", 1, { join_snapshot: true }));
  r.send(landing(10));
  r.send(snapEnd(10));
  assert.equal(r.intervals().length, 0, "blind: no datagram heard yet");
  assert.equal((r.page().rows[0] as Row).coverage, "unknown");
  r.send(health(11, r.clock.now()));
  const rows = r.intervals();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.through_rec_seq, 11);
  assert.deepEqual((rows[0]!.generation as Row).conn, 1);
});

test("a host daemon that doesn't serve join snapshots never gives coverage (joined_late stands)", () => {
  const r = rig();
  r.client.start();
  r.connect();
  r.send(
    R("hello", 1),
    landing(10),
    health(11, r.clock.now()),
    health(12, r.clock.now()),
  );
  assert.equal(r.intervals().length, 0);
  assert.equal(r.page().rows[0]!.unknown_reason, "awaiting_baseline");
  // Positive control: the same records from a daemon that serves the snapshot do open.
  const served = rig();
  served.client.start();
  joinHealthy(served);
  served.send(health(12, served.clock.now()));
  assert.equal(served.intervals().length, 1);
});

test("a forward rec_seq gap closes coverage (sequence_gap); records after it on the same link open nothing; only a fresh baseline does, prospectively", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  const beforeGap = r.clock.now();
  seq += 5; // four records lost
  r.send(frame(++seq, 2, r.clock.now()));
  r.send(health(++seq, r.clock.now()));
  r.send(health(++seq, r.clock.now()));
  let rows = r.intervals();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.close_reason, "sequence_gap");
  assert.equal(rows[0]!.through, new Date(beforeGap).toISOString());
  // Reconnect with a complete snapshot: a new baseline, a new connection generation.
  r.sock().hangUp();
  r.timers.advance(40_000);
  const rejoinAt = r.clock.now();
  joinHealthy(r, seq + 1);
  rows = r.intervals();
  assert.equal(rows.length, 2);
  assert.equal((rows[1]!.generation as Row).conn, 2);
  assert.ok(Date.parse(String(rows[1]!.from)) > rejoinAt);
  assert.equal(rows[0]!.close_reason, "sequence_gap", "the break stays");
});

test("reconnect snapshot after an item expired: the snapshot is a new starting cut, never a fill of the disconnection", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  const lastHeard = r.clock.now();
  r.sock().hangUp();
  const downAt = r.clock.now();
  r.timers.advance(120_000); // the item's local expiry passes while away
  joinHealthy(r, seq + 3);
  const rows = r.intervals();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.through, new Date(lastHeard).toISOString());
  assert.equal(rows[0]!.closed_at, new Date(downAt).toISOString());
  // The consumer's own close processing comes first: a run that ended without bye.
  assert.equal(rows[0]!.close_reason, "receiver_unhealthy");
  assert.ok(Date.parse(String(rows[1]!.from)) >= downAt + 120_000);
});

test("loss-reason rollover: a records_lost pushed out of the capped reason list doesn't reopen or erase the recorded break", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  seq += 3;
  r.send(health(++seq, r.clock.now())); // a gap: records_lost
  for (let i = 0; i < 20; i++) r.send(R("fatal", ++seq, { reason: `r${i}` }));
  assert.ok(!r.client.consumer.healthReasons.includes("records_lost"));
  const rows = r.intervals();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.close_reason, "sequence_gap");
  assert.equal((r.page().rows[0] as Row).coverage, "unknown");
  const breaks = r.page().accounting as Row & {
    breaks: Record<string, number>;
  };
  assert.ok(breaks.breaks.sequence_gap! >= 1);
  assert.ok(breaks.breaks.receiver_unhealthy! >= 20);
});

test("malformed, unknown-type, over-long and out-of-order records break every subject on the transport", () => {
  for (const bad of [
    "{not json",
    JSON.stringify(R("weird_new_type", 0)),
    "x".repeat(70_000),
    "regression",
  ]) {
    const r = rig({ gloss: ["ops:ops.fleet", "ops:ops.other"] });
    r.client.start();
    let seq = joinHealthy(r);
    r.send(frame(++seq, 1, r.clock.now()));
    if (bad === "regression") r.send(health(seq - 1, r.clock.now()));
    else {
      r.advance(10);
      const line = bad.startsWith('{"v')
        ? JSON.stringify({ ...JSON.parse(bad), rec_seq: ++seq })
        : bad;
      r.sock().emit("data", `${line}\n`);
    }
    const rows = r.intervals();
    assert.deepEqual(
      rows.map((x) => [x.subject, x.close_reason]),
      [
        ["ops:ops.fleet", "malformed_record"],
        ["ops:ops.other", "malformed_record"],
      ],
      bad.slice(0, 20),
    );
  }
});

test("consumer: a tuned live-set drop breaks its own station:stream, and admissions carry identity metadata only", () => {
  const c = new RecordConsumer({ tune: ["ops:ops.fleet"] });
  c.trackCoverage();
  const now = 1_790_000_000_000;
  c.feed(R("hello", 1), now);
  c.feed(landing(2), now);
  c.takeCoverage();
  c.feed(frame(3, 1, now), now);
  const one = c.takeCoverage()!;
  assert.deepEqual(one.admissions, [
    { station: "ops", stream: "ops.fleet", key: "f6eecf2f43082a97" },
  ]);
  assert.deepEqual(one.progress, { recSeq: 3 });
  let seq = 3;
  for (let i = 0; i < 4_096; i++) c.feed(frame(++seq, 100 + i, now), now);
  c.takeCoverage();
  c.feed(frame(++seq, 9_999, now), now);
  const full = c.takeCoverage()!;
  assert.deepEqual(full.breaks, [
    { reason: "live_overflow", station: "ops", stream: "ops.fleet" },
  ]);
  assert.equal(full.admissions.length, 0);
});

test("the stop step closes at the observed stop (clean_stop) and the recorder file says so after", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  r.advance(500);
  const stopAt = r.clock.now();
  r.client.stop();
  r.recorder.close();
  const again = new CoverageRecorder({
    store: new CoverageStore(r.path, "test-daemon"),
    contract: "host-daemon/1",
    ears: ["gloss"],
  });
  const res = again.exportPage({ ear: "gloss" });
  assert.ok(res.ok);
  const rows = (res.ok ? (res.doc.rows as Row[]) : []).filter(
    (x) => x.kind === "interval",
  );
  assert.equal(rows[0]!.close_reason, "clean_stop");
  assert.equal(rows[0]!.closed_at, new Date(stopAt).toISOString());
});

test("a hook that throws doesn't stop the client; it is counted", () => {
  const client = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune: { gloss: ["ops:ops.fleet"] },
    logger,
    connect: () => new FakeSock() as unknown as Socket,
  });
  client.setCoverageHooks({
    step() {
      throw new Error("boom");
    },
  });
  client.start();
  assert.equal(client.coverageHookErrors, 2);
  client.stop();
});

test("the embedded source states only its tune, as an unproven source", () => {
  const steps: CoverageStep[] = [];
  const embedded = new GuardedEmbedded(
    {} as never,
    { hostSocket: "/nonexistent", tune: { gloss: ["ops:a"] } } as never,
    logger,
    async () => true,
  );
  assert.equal(embedded.coverageContract, "unproven");
  embedded.setCoverageHooks({ step: (s) => steps.push(s) });
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.cause, "tune");
  assert.equal(steps[0]!.condition.source, "embedded");
  assert.deepEqual(steps[0]!.tune, { gloss: ["ops:a"] });
});

// 🌫's ruling on the fresh-baseline rule (#152): a fresh baseline may start a new interval
// prospectively despite a standing sticky loss word, but clearing the word is no proof.

test("baseline ruling (1): the old break stays in the recorded history after a fresh baseline opens a new interval", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  seq += 3;
  r.send(health(++seq, r.clock.now())); // a forward gap: records_lost
  r.sock().hangUp();
  r.timers.advance(40_000);
  joinHealthy(r, seq + 1); // same run: a rejoin, records_lost still standing
  r.send(health(seq + 3, r.clock.now()));
  assert.ok(r.client.consumer.healthReasons.includes("records_lost"));
  const rows = r.intervals();
  assert.deepEqual(
    rows.map((x) => [x.state, x.close_reason, (x.generation as Row).conn]),
    [
      ["closed", "sequence_gap", 1],
      ["open", null, 2],
    ],
  );
  assert.ok(String(rows[1]!.from) > String(rows[0]!.closed_at));
  const acc = r.page().accounting as Row & { breaks: Record<string, number> };
  assert.ok(acc.breaks.sequence_gap! >= 1);
});

test("baseline ruling (2): a complete snapshot from an earlier connection can't open the next one", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r); // connection 1: complete snapshot, coverage
  r.send(frame(++seq, 1, r.clock.now()));
  assert.equal(r.intervals().length, 1);
  r.sock().hangUp();
  r.timers.advance(40_000);
  // Connection 2's daemon doesn't serve the snapshot: connection 1's doesn't count for it.
  r.connect();
  r.send(R("hello", 1), landing(seq + 2));
  r.send(health(seq + 3, r.clock.now()), health(seq + 4, r.clock.now()));
  const rows = r.intervals();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.state, "closed");
  assert.equal(r.page().rows[0]!.unknown_reason, "awaiting_baseline");
});

test("baseline ruling (2): another run's hello can't vouch for this run; only this run's own hello and landing can", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r); // run a1b2 over the bootstrap
  r.send(frame(++seq, 1, r.clock.now()));
  // Run b: its hello is read, then run c's records begin before b ever lands.
  r.send(R("hello", 1, {}, "b"));
  r.send(R("landing_state", 1, { mute: null, breaker: "closed" }, "c"));
  r.send(R("health", 2, { last_datagram_at: r.clock.now(), reasons: [] }, "c"));
  r.send(R("health", 3, { last_datagram_at: r.clock.now(), reasons: [] }, "c"));
  assert.equal(r.client.consumer.run, "c");
  assert.deepEqual(
    r.intervals().map((x) => x.state),
    ["closed"],
    "run c was never read from its own hello",
  );
  // Positive control: run d read from its own hello, then its landing, is a baseline.
  r.send(R("hello", 1, {}, "d"));
  r.send(R("landing_state", 2, { mute: null, breaker: "closed" }, "d"));
  r.send(R("health", 3, { last_datagram_at: r.clock.now(), reasons: [] }, "d"));
  const rows = r.intervals();
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.state, "open");
  assert.match(String((rows[1]!.generation as Row).run), /^run:[0-9a-f]{8}$/u);
});

test("baseline ruling (3): a new loss closes coverage again though records_lost already stands; the event counts, not the word", () => {
  const r = rig();
  r.client.start();
  let seq = joinHealthy(r);
  r.send(frame(++seq, 1, r.clock.now()));
  r.sock().hangUp();
  r.timers.advance(40_000);
  seq = joinHealthy(r, seq + 1); // a rejoin: records_lost raised and standing
  r.send(health(++seq, r.clock.now()));
  assert.ok(r.client.consumer.healthReasons.includes("records_lost"));
  assert.equal(r.intervals().at(-1)!.state, "open");
  seq += 4; // a second, new forward gap while the word already stands
  r.send(health(++seq, r.clock.now()));
  r.send(health(++seq, r.clock.now()));
  const last = r.intervals().at(-1)!;
  assert.equal(last.state, "closed");
  assert.equal(last.close_reason, "sequence_gap");
  assert.equal(
    r.intervals().length,
    2,
    "nothing reopens without a fresh baseline",
  );
});

// 🌫's review 6100583167 at 6776980.

test("F1: a malformed or unknown record between a new run's hello and its landing voids that baseline; the landing can't open", () => {
  for (const between of ["malformed", "unknown"] as const) {
    const r = rig();
    r.client.start();
    let seq = joinHealthy(r);
    r.send(frame(++seq, 1, r.clock.now()));
    r.send(R("hello", 1, {}, "e"));
    let next = 2;
    if (between === "malformed") {
      r.advance(10);
      r.sock().emit("data", "{not json\n");
    } else r.send(R("weird_new_type", next++, {}, "e"));
    r.send(R("landing_state", next++, { mute: null, breaker: "closed" }, "e"));
    r.send(
      R(
        "health",
        next++,
        { last_datagram_at: r.clock.now(), reasons: [] },
        "e",
      ),
    );
    r.send(
      R(
        "health",
        next++,
        { last_datagram_at: r.clock.now(), reasons: [] },
        "e",
      ),
    );
    assert.equal(r.client.consumer.run, "e");
    assert.deepEqual(
      r.intervals().map((x) => x.state),
      ["closed"],
      between,
    );
    assert.equal(r.page().rows[0]!.coverage, "unknown", between);
  }
});
