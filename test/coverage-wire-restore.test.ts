// frond-ear#164, 🌿's P2 on #166: every value the recorder writes from wire input the record
// v1 client accepts must restore at the next start. Each case drives the real RecordClient on a
// fake socket (fake time, signal accounting on) into a CoverageRecorder on a scratch file,
// stops cleanly, checks the value reached the file, then starts again on that file: the start
// must restore it. Never a live daemon, socket or state directory.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { CoverageRecorder, CoverageStore } from "../src/canticle/coverage.ts";
import { RecordClient } from "../src/canticle/record-client.ts";
import { RECORD_V } from "../src/canticle/records.ts";
import { StructuredLogger } from "../src/logger.ts";
import { frameFields, runScenario } from "./coverage-scenario.ts";
import { FakeClock, FakeTimers } from "./helpers.ts";

type R = Record<string, unknown>;
const OWNER = "test-daemon";
const RUN = "a1b2";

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

interface WireCase {
  /** The run's first rec_seq (landing_state); hello is 9 before it. */
  base?: number;
  /** `times.local_expiry_at` of the second live frame, relative to nothing (absolute ms). */
  expiry?: number;
  epoch?: number;
  seq?: number | string;
}

/** One run through the real client into a recorder on `path`, then a clean stop. */
function hear(path: string, c: WireCase): void {
  const clock = new FakeClock(1_790_000_000_000);
  const timers = new FakeTimers(clock);
  const mono = () => clock.now() - 1_789_999_990_000;
  const sockets: FakeSock[] = [];
  const recorder = new CoverageRecorder({
    store: new CoverageStore(path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
    monotonic: mono,
    now: () => clock.now(),
  });
  const client = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune: { g: ["ops:a"] },
    logger: new StructuredLogger(() => {}),
    clock,
    timers,
    monotonic: mono,
    connect: () => {
      const s = new FakeSock();
      sockets.push(s);
      return s as unknown as Socket;
    },
  });
  client.setCoverageHooks(recorder);
  const base = c.base ?? 10;
  let recSeq = base;
  const send = (type: string, n: number, extra: R = {}) => {
    clock.advance(10);
    sockets
      .at(-1)!
      .emit(
        "data",
        `${JSON.stringify({ v: RECORD_V, type, rec_seq: n, run: RUN, ...extra })}\n`,
      );
  };
  client.start();
  clock.advance(10);
  sockets.at(-1)!.emit("connect");
  send("hello", base - 9, { join_snapshot: true });
  send("landing_state", base, { mute: null, breaker: "closed" });
  send("snapshot_end", base, { watermark: base, count: 0, truncated: false });
  send("health", ++recSeq, { last_datagram_at: clock.now(), reasons: [] });
  send("frame", ++recSeq, frameFields(clock.now(), "ops", "a", 1));
  const second = frameFields(clock.now(), "ops", "a", c.seq ?? 2, {
    ...(c.epoch !== undefined ? { epoch: c.epoch } : {}),
  });
  if (c.expiry !== undefined) (second.times as R).local_expiry_at = c.expiry;
  send("frame", ++recSeq, second);
  send("health", ++recSeq, { last_datagram_at: clock.now(), reasons: [] });
  // What it accounted, it prints: the open window's admission cursor, every page.
  let after: string | undefined;
  let pages = 0;
  do {
    const p = recorder.signalsPage({
      ear: "g",
      subject: "ops:a",
      ...(after !== undefined ? { after } : {}),
    });
    if (!p.ok) throw new Error(`signals page refused: ${p.reason}`);
    pages += 1;
    const page = p.doc.page as { next?: string; more?: boolean };
    after = page.more === true ? page.next : undefined;
  } while (after !== undefined && pages < 100);
  recorder.checkpoint();
  client.stop();
  recorder.close();
}

/** The next start on `path`: what it restored. */
function restart(path: string) {
  const recorder = new CoverageRecorder({
    store: new CoverageStore(path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
  });
  const r = recorder.exportPage({ ear: "g" });
  if (!r.ok) throw new Error(r.text);
  const source = r.doc.source as R;
  const out = { restored: source.restored, boot: recorder.boot };
  recorder.close();
  return out;
}

const column = (path: string, sql: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare(sql).all() as R[];
  db.close();
  return rows.map((r) => Object.values(r)[0]);
};
const scratch = () =>
  join(
    mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fe-covwire-")),
    "coverage.db",
  );

test("#166 P2 control: an ordinary run restores at the next start", () => {
  const path = scratch();
  hear(path, {});
  assert.deepEqual(restart(path), { restored: true, boot: 2 });
});

test("#166 P2 (A): a record that arrives with a negative local_expiry_at, heard while open, restores at the next start", () => {
  const path = scratch();
  hear(path, { expiry: -5 });
  assert.ok(
    column(path, "SELECT local_expiry_at FROM signal_rows").includes(-5),
    "the value reached the file",
  );
  assert.deepEqual(restart(path), { restored: true, boot: 2 });
});

test("#166 P2 (B): a host run whose rec_seq is negative restores at the next start", () => {
  const path = scratch();
  hear(path, { base: -51 });
  const seqs = column(path, "SELECT through_rec_seq FROM intervals");
  assert.ok(
    seqs.length > 0 && seqs.every((n) => (n as number) < 0),
    `the value reached the file: ${JSON.stringify(seqs)}`,
  );
  assert.deepEqual(restart(path), { restored: true, boot: 2 });
});

// The general guard: every wire field that reaches a stored row, at the edges of what the
// client accepts (any safe integer for a number, any string for a word), written and then
// restored. A value the recorder writes must restore; one it can't account for must not reach
// the file at all.
const EDGES = [
  Number.MIN_SAFE_INTEGER,
  -8_640_000_000_000_001,
  -8_640_000_000_000_000,
  -1,
  0,
  8_640_000_000_000_000,
  8_640_000_000_000_001,
  Number.MAX_SAFE_INTEGER,
];
for (const v of EDGES) {
  test(`#166 guard: local_expiry_at ${v} from the wire never leaves a file the next start refuses`, (t) => {
    const path = scratch();
    hear(path, { expiry: v });
    const rows = column(path, "SELECT local_expiry_at FROM signal_rows");
    t.diagnostic(JSON.stringify({ rows }));
    // One no Date can hold is not accounted (arrival_unaccounted), so never stored.
    if (Math.abs(v) > 8.64e15) assert.ok(!rows.includes(v));
    assert.deepEqual(restart(path), { restored: true, boot: 2 });
  });
  test(`#166 guard: epoch ${v} from the wire never leaves a file the next start refuses`, () => {
    const path = scratch();
    hear(path, { epoch: v });
    assert.deepEqual(restart(path), { restored: true, boot: 2 });
  });
}
for (const base of [
  Number.MIN_SAFE_INTEGER + 10,
  -1,
  0,
  Number.MAX_SAFE_INTEGER - 10,
]) {
  test(`#166 guard: a run whose rec_seq starts at ${base} never leaves a file the next start refuses`, () => {
    const path = scratch();
    hear(path, { base });
    assert.deepEqual(restart(path), { restored: true, boot: 2 });
  });
}
for (const seq of [0, "0", "18446744073709551615"]) {
  test(`#166 guard: frame seq ${JSON.stringify(seq).slice(0, 24)} never leaves a file the next start refuses`, () => {
    const path = scratch();
    hear(path, { seq });
    assert.deepEqual(restart(path), { restored: true, boot: 2 });
  });
}

test("#166 guard: the full record v1 scenario (snapshot, gap, rejoin, an expired item, a clean stop) leaves a file that restores, signals on", () => {
  const { path } = runScenario({ signals: true });
  assert.deepEqual(restart(path), { restored: true, boot: 2 });
});
